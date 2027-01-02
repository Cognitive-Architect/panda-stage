import { imageSourceIdentity } from '../../domain/models/partSourceEvidence';
import { readImageSourceEvidence } from '../../domain/services/PartSourceEvidenceService';
import { readRehearsalValue, readShotTake } from '../../domain/services/RehearsalChanges';
import { isDeepStrictEqual } from 'node:util';
import { defaultSeriesCutId } from '../../shared/series-saved-scene';
import { SeriesQuotaJournalSchema } from '../../shared/series-quota-api';
import { displaySeriesQuota, initializeSeriesQuota, reviseSeriesQuota } from './SeriesQuotaLedger';
import { missingOriginalSeriesDelivery } from '../../shared/series-delivery-api';
import type { SeriesDeliveryService } from './SeriesDeliveryService';
import { inspectGenesisAsset, inspectGenesisAssetVersion } from './genesis-asset-health';
import { editShotTake, preserveShotTakes } from '../../domain/services/ShotTakeService';
import { hasActiveDirectorPreferences } from '../../domain/scene/director-preferences';
import { BUILTIN_DIRECTOR_STYLES } from '../../domain/scene/director-style-pass';
import { LayerService } from '../../domain/services/LayerService';
import { audioClipSourceTimeMs, inspectPreviewAudioAsset, resolveRecordingSourceRange } from '../../domain/audio-contract';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { dialogueSpeakerCandidates, resolveDialogueSpeakerLayer } from '../../domain/selectors/dialogue-speaker';
import { reconcileDialogueMouthPoses } from '../../domain/services/mouthPoses';
import { characterFaceBindings, replaceCharacterDefinitionInPlace, type ImportedFaceIds } from '../../domain/services/CharacterSkinAndMigrationService';
import { replaceAudioAssetInPlace, replaceLayerSourceInPlace } from '../../domain/services/BatchLayerEditService';
import { normalizeSceneResourceName } from '../../domain/scene/sceneResolver';
import { planAutoScenes } from '../../domain/scene/scenePlanner';
import { parseScriptSceneInput } from '../../domain/scene/scriptPerformanceInput';
import type { MissingDialogueRecording } from '../../domain/scene/genesisScriptUpdate';
import { genesisUsesDirectorBaseline } from '../../domain/scene/genesisScriptUpdate';
import { occurrenceId } from '../../domain/composition-audio-occurrences';
import { ProjectSchema } from '../../domain/models/project';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Project } from '../../domain/models/project';
import { seriesEpisodeScriptDefaults, planSeriesEpisode, seriesSlotValues } from '../../domain/services/SeriesTemplateService';
import { buildImportedProjectCandidate, collectProjectResourceClosure, projectShotAssetClosure, type ProjectResourceImportSelection } from '../../domain/services/ProjectResourceImportPlanner';
import { HashService } from './HashService';
import { selectedSourceVersion } from './selected-source-version';
import type { Asset } from '../../domain/models/asset';
import { PROJECT_ROOT_EXTENSION } from '../../shared/project-api';
import { SeriesBatchContinueSchema, SeriesBatchSubmissionSchema, SeriesEpisodeProductionInputSchema, SeriesScriptInputSchema, SeriesCutGapSchema, SeriesProductionPlanSchema, SeriesProductionBriefSchema, SeriesProductionPresetSchema, SeriesPinnedMediaUnverifiedSchema, PortableEpisodeCheckPacketSchema,
  EpisodeUpgradeResultSchema, SceneComparisonSchema, TemplateSceneTargetSchema, type SeriesBatchAction, type SeriesBatchReceipt, type SeriesCutReview, type SeriesEpisodeTakeover } from '../../shared/series-production-api';
import { AssetImportSaveUncertain, AssetImportService, type AssetImportRevisionSnapshot, type AssetImportServiceOptions } from './AssetImportService';
import { GenesisScriptService } from './GenesisScriptService';
import { PROJECT_FILE_NAME } from './ProjectFileSystemService';
import { ProjectService } from './ProjectService';
import type { ProjectOperationCoordinator } from './ProjectOperationCoordinator';
import { assessSeriesProduction, inspectPlannedEpisode, inspectSavedEpisode } from './SeriesProductionPlan';
import { createRehearsalDraftStore } from '../ipc/desktop-automation-rehearsal-drafts';
import { createDirectorReviewStore } from '../ipc/desktop-automation-director';
import { createProductionRecoveryStore, inspectProductionRestart, productionOutputIdentity, productionRoot, verifyProductionRecoveryProof } from '../ipc/desktop-automation-production-recovery';
import { resolveProjectAssetPath } from './project-asset-path';
import { captureRoughCutGaps, checkSavedRoughCutGaps, roughCutPropBinding, roughCutVoiceEvidence, roughCutVoiceFileMissing, roughCutMediaReadable, savedRoughCutGapTargets, roughCutSceneSelection, readRoughCutSceneCoverage, MAX_ROUGH_CUT_GAPS } from './SeriesRoughCutEvidence';
import { readBoundedJsonFile, writeDurableJsonFile } from './fla-commit-primitives';
import { claimLocalProfileLease } from './local-profile-lease';

const MAX_RECORD = 4_000_000;
const Clock = z.string().min(1).max(80);
// Keep old receipts bounded; do not keep entire mutable episode outputs for each retry.
const SettledOperation = z.strictObject({ state: z.enum(['partial', 'completed', 'failed']),
  projectUpdatedAt: Clock.optional(), sourceId: z.uuid().optional() });
const Work = z.strictObject({ operationId: z.uuid(), fingerprint: z.string(), input: SeriesScriptInputSchema,
  expectedProjectUpdatedAt: Clock.optional(),
  legacyRecordings: z.record(z.uuid(), z.string().regex(/^[a-f0-9]{64}$/u)).optional(),
  changedRecordings: z.array(z.uuid()).optional() });
const TemplatePin = z.strictObject({ templateRoot: z.string(), templateVersionId: z.uuid(), templateSignature: z.string(), templateVersion: z.number().int().positive().optional() });
const Receipt = z.strictObject({
  projectUpgrade: EpisodeUpgradeResultSchema.optional(),
  ...SeriesEpisodeProductionInputSchema.shape, templatePin: TemplatePin.optional(),
  state: z.enum(['pending', 'running', 'uncertain', 'partial', 'completed', 'failed']),
  attempt: Work,
  pastOperations: z.array(z.strictObject({ id: z.uuid(), fingerprint: z.string(), result: SettledOperation.optional() })).max(32),
  pinnedMediaUnverified: SeriesPinnedMediaUnverifiedSchema.optional(),
  retryMissingPinnedAsset: z.literal(true).optional(),
  projectRoot: z.string().optional(), projectId: z.uuid().optional(), projectUpdatedAt: Clock.optional(),
  savedManifest: z.string().regex(/^[0-9a-f]{64}$/u).optional(), canonicalRootSignature: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  priorSignature: z.string().optional(), pendingToken: z.uuid().optional(),
  voicePickups: z.array(z.strictObject({ ordinal: z.number().int().min(1).max(4000), label: z.string().max(300),
    shotId: z.uuid().optional(), dialogueId: z.uuid().optional() })).max(64).optional(),
  sourceId: z.uuid().optional(), resultingShotIds: z.array(z.uuid()).max(1000).optional(),
  gaps: z.array(SeriesCutGapSchema).max(MAX_ROUGH_CUT_GAPS).optional(), omittedGaps: z.number().int().nonnegative().optional(),
  historicalOmittedGaps: z.number().int().nonnegative().optional(),
  notices: z.array(z.string().max(1000)).max(32).optional(), uncertainty: z.string().max(1000).optional(), plannedComplete: z.boolean().optional(),
});
// A native media import may have saved or left owned files despite an error.
// Store the exact intent before invoking the importer; a missing in-memory
// recovery closure after restart is not proof that nothing was written.
const SceneImportIntent = z.strictObject({
  operationId: z.uuid(), episodeId: z.uuid(), kind: z.enum(['copy-template-scene', 'adopt-template-scene']),
  actionDigest: z.string(), destination: z.string(), destinationProjectId: z.uuid(), canonicalDestinationSignature: z.string(),
  originalProjectId: z.uuid(), originalSavedDigest: z.string(), targetVersionId: z.uuid(), targetSignature: z.string(),
  target: TemplateSceneTargetSchema, baselineDigest: z.string(), templateRoot: z.string().optional(),
  expected: z.strictObject({ digest: z.string(), assetId: z.uuid(), additionalAssetIds: z.array(z.uuid()).optional(), originalTakeId: z.uuid().optional(),
    adoptedTakeId: z.uuid().optional() }).optional(),
});
type SceneImportIntent = z.infer<typeof SceneImportIntent>;
const SavedComparison = SceneComparisonSchema.extend({ mediaIds: z.array(z.uuid()) });
const Journal = z.strictObject({ sceneComparisons: z.array(SavedComparison).optional(), batchId: z.uuid(), fingerprint: z.string(), parentDirectory: z.string(),
  ...TemplatePin.shape, seriesIdentity: z.strictObject({ seriesId: z.uuid(), templateId: z.uuid() }).optional(), episodes: z.array(Receipt).min(1).max(12), urgentEpisodeId: z.uuid().optional(), paused: z.literal(true).optional(), planning: SeriesProductionPlanSchema.optional(), quota: SeriesQuotaJournalSchema.optional(), sceneImports: z.array(SceneImportIntent).max(12).optional() });
type Journal = z.infer<typeof Journal>;
type Receipt = z.infer<typeof Receipt>;
type PriorityChange = { execute: (journal: Journal) => Promise<SeriesBatchReceipt>;
  resolve: (receipt: SeriesBatchReceipt) => void; reject: (cause: unknown) => void };
const templatePin = (journal: Journal, row: Receipt): z.infer<typeof TemplatePin> => row.templatePin ?? {
  templateRoot: journal.templateRoot, templateVersionId: journal.templateVersionId, templateSignature: journal.templateSignature, templateVersion: journal.templateVersion,
};
const validId = z.uuid();
// A running journal with an intent token can be the last durable write before a crash.
const needsSaveProof = (row: Receipt) => row.state === 'uncertain' || (row.state === 'running' && !!row.pendingToken);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 1000);
const episodeReceiptIdentity = (row: Receipt) => ({
  name: row.name, episodeId: row.episode.episodeId, productionOrder: row.episode.productionOrder, storyStart: row.episode.storyStart,
  storyEnd: row.episode.storyEnd, projectRoot: row.projectRoot, projectId: row.projectId,
  ...(row.productionPolicy ? { productionPolicy: row.productionPolicy } : {}),
});
// The saved original order and episode identities remain unchanged while the
// temporary selection changes only scheduling and the corresponding receipt order.
const episodeOrder = ({ episodes, urgentEpisodeId }: Journal) => urgentEpisodeId
  ? [...episodes].sort((a, b) => Number(b.episode.episodeId === urgentEpisodeId) - Number(a.episode.episodeId === urgentEpisodeId))
  : episodes;
const publicReceipt = (journal: Journal) => {
  const { batchId, templateVersionId, planning, quota, urgentEpisodeId, paused } = journal;
  return { batchId, templateVersionId, planning, ...(paused && { paused }), ...(urgentEpisodeId && { urgentEpisodeId }),
    ...(journal.sceneComparisons?.length ? { sceneComparisons: journal.sceneComparisons.map(proof => SceneComparisonSchema.strip().parse(proof)) } : {}),
    ...(journal.sceneImports?.length ? { pendingTemplateSceneImports: journal.sceneImports.map(({ operationId, episodeId, destination, kind }) => ({ operationId, episodeId, destination, kind })) } : {}),
    ...(quota ? { quota: displaySeriesQuota(quota) } : {}), episodes: episodeOrder(journal).map(row => ({
      ...episodeReceiptIdentity(row), ...(row.projectUpgrade && { projectUpgrade: row.projectUpgrade }),
      templateVersionId: templatePin(journal, row).templateVersionId, operationId: row.attempt.operationId, state: row.state,
      ...(row.pinnedMediaUnverified ? { pinnedMediaUnverified: row.pinnedMediaUnverified } : {}),
      projectUpdatedAt: row.projectUpdatedAt, sourceId: row.sourceId, resultingShotIds: row.resultingShotIds,
      notices: row.uncertainty ? [...row.notices ?? [], row.uncertainty] : row.notices,
    })) };
};

const portablePathKey = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
// Match fs.promises.realpath's native canonicalization inside synchronous
// commit guards. The legacy JS realpathSync can retain Windows short names.
const canonicalPathKeySync = (value: string) => portablePathKey(realpathSync.native(value));

async function inspectPortableAsset(root: string, asset: Asset): Promise<
  { status: 'verified'; sha256: string } | { status: 'missing' | 'different' | 'not-verified' }> {
  try {
    const canonicalRoot = await realpath(root);
    if (portablePathKey(canonicalRoot) !== portablePathKey(root)) return { status: 'not-verified' };
    const ownedAssets = path.join(canonicalRoot, 'assets');
    const assetsInfo = await lstat(ownedAssets);
    if (!assetsInfo.isDirectory() || assetsInfo.isSymbolicLink() ||
        portablePathKey(await realpath(ownedAssets)) !== portablePathKey(ownedAssets)) return { status: 'not-verified' };
    const candidate = path.resolve(canonicalRoot, asset.relativePath);
    const selected = await resolveProjectAssetPath(canonicalRoot, asset.relativePath, {
      preserveMissingErrors: true, preservePermissionErrors: true,
    });
    if (!selected || portablePathKey(selected) !== portablePathKey(candidate)) return { status: 'not-verified' };
    const info = await lstat(candidate, { bigint: true });
    if (!info.isFile() || !asset.sha256) return { status: 'not-verified' };
    const version = selectedSourceVersion(info);
    const actual = await new HashService().hashFile(selected, undefined, version);
    // Recheck project-owned routing after streaming, not just the opened fd.
    if (portablePathKey(await realpath(ownedAssets)) !== portablePathKey(ownedAssets) ||
        portablePathKey(await realpath(candidate)) !== portablePathKey(selected) ||
        portablePathKey(await realpath(root)) !== portablePathKey(canonicalRoot))
      return { status: 'not-verified' };
    return actual.hex === asset.sha256 ? { status: 'verified', sha256: actual.hex } : { status: 'different' };
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'not-verified' };
  }
}

function mergeEpisodeRecipeBindings(defaults: Readonly<Record<string, string>>, explicit?: Readonly<Record<string, string>>) {
  const merged = new Map<string, string>();
  for (const bindings of [defaults, explicit ?? {}])
    for (const [name, id] of Object.entries(bindings)) merged.set(name.trim().toLocaleLowerCase(), id);
  return merged;
}

function episodeDependencyAssets(project: Project, selections: readonly ProjectResourceImportSelection[]) {
  // Same-version native copies can use media (such as video) that cross-project
  // import does not support. Capture the dependency before that import filter.
  const observed = new Map<string, Asset>();
  collectProjectResourceClosure(project, selections, asset => observed.set(asset.id, asset));
  return [...observed.values()];
}

function presentationSelections(project: Project): ProjectResourceImportSelection[] {
  return project.editorialSequences?.flatMap(sequence => sequence.presentations?.flatMap(profile => [
    ...(profile.introShotId ? [{ kind: 'whole-shot' as const, id: profile.introShotId }] : []),
    ...(profile.outroShotId ? [{ kind: 'whole-shot' as const, id: profile.outroShotId }] : []),
    ...(profile.watermark ? [{ kind: 'image' as const, id: profile.watermark.assetId }] : []),
  ]) ?? []) ?? [];
}

function pinnedEpisodeAssets({ project, resolved }: ReturnType<typeof planSeriesEpisode>,
  input: Receipt['input']) {
  if (!project?.seriesTemplate) throw new Error('无法核对本集固定素材。');
  const selections = presentationSelections(project);
  for (const slot of project.seriesTemplate.spec.slots) {
    const id = resolved[slot.id];
    if (!id || slot.kind === 'director' || slot.kind === 'recipe' || slot.kind === 'voice') continue;
    selections.push({ kind: slot.kind === 'actor' ? 'character' : 'image', id });
  }
  // Resolve the same native stages Genesis uses against this frozen episode
  // catalog. The final stage knows name matches and inherited template media,
  // including when an explicit override replaces the template's own resource.
  const { blocks } = parseScriptSceneInput(input.script);
  const stages = planAutoScenes(project, blocks, input.scene);
  const slotInputs = seriesEpisodeScriptDefaults(project, Boolean(input.update));
  const voiceBindings = new Map<string, string | null>(Object.entries(slotInputs.audioByOrdinal).map(([ordinal, voice]) => [ordinal, voice.audioAssetId]));
  for (const [ordinal, voice] of Object.entries(input.audioByOrdinal ?? {}))
    if (voice.audioAssetId !== undefined) voiceBindings.set(ordinal, voice.audioAssetId);
  for (const id of voiceBindings.values()) if (id) selections.push({ kind: 'audio', id });
  for (const id of mergeEpisodeRecipeBindings(slotInputs.recipeByName, input.recipeByName).values())
    selections.push({ kind: 'action-recipe', id });
  return episodeDependencyAssets(stages.candidateProject ?? project, [
    ...selections, ...stages.createdShotIds.map(id => ({ kind: 'whole-shot' as const, id })),
  ]);
}

async function verifyPinnedEpisodeAssets(root: string, assets: readonly Asset[]) {
  const unsupported: string[] = [];
  const hashed = new Map<string, string>();
  const hash = new HashService();
  for (const asset of assets) {
    const copied = await resolveProjectAssetPath(root, asset.relativePath);
    if (!copied) throw new Error(`找不到固定素材：${asset.relativePath}`);
    if (!asset.sha256) {
      unsupported.push(asset.relativePath);
      continue;
    }
    let actual = hashed.get(asset.relativePath);
    if (!actual) {
      actual = (await hash.hashFile(copied)).hex;
      hashed.set(asset.relativePath, actual);
    }
    if (actual !== asset.sha256) throw new Error(`固定素材与登记内容不一致：${asset.relativePath}`);
  }
  return unsupported;
}

type SlotComparison = NonNullable<SeriesBatchReceipt['templateUpgrade']>['rows'][number]['slotComparisons'][number];
type SlotEvidence = NonNullable<SlotComparison['original']>;
type SeriesSlot = NonNullable<Project['seriesTemplate']>['spec']['slots'][number];

/** Compare saved definitions plus verified dependent media, never just stable resource IDs. */
async function slotVersionEvidence(project: Project, root: string, slot: SeriesSlot, id: string): Promise<SlotEvidence | undefined> {
  const named = seriesSlotValues(project, slot.kind).find(item => item.id === id);
  if (!named) return undefined;
  const resource = slot.kind === 'actor' ? project.characters.find(row => row.id === id) :
    slot.kind === 'recipe' ? project.actionRecipes?.find(row => row.id === id) :
    slot.kind === 'director' ? [...BUILTIN_DIRECTOR_STYLES, ...project.directorStyles ?? []].find(row => row.id === id) :
    project.assets.find(row => row.id === id);
  if (!resource) return undefined;
  const libraryVersionId = slot.kind === 'actor' ? project.characters.find(row => row.id === id)?.importProvenance?.library?.versionId :
    project.libraryInstallations?.find(row => row.targetId === id && row.kind === (slot.kind === 'recipe' ? 'action-recipe' :
      slot.kind === 'voice' ? 'audio' : 'image'))?.versionId;
  if (slot.kind === 'director') return { resourceId: id, name: named.name, definitionDigest: digest(resource), media: 'not-required' };
  const selection: ProjectResourceImportSelection = { id, kind: slot.kind === 'actor' ? 'character' :
    slot.kind === 'recipe' ? 'action-recipe' : slot.kind === 'voice' ? 'audio' : 'image' };
  const observed = new Map<string, Asset>();
  const closure = collectProjectResourceClosure(project, [selection], asset => observed.set(asset.id, asset));
  const assets = [...observed.values()].sort((a, b) => a.id.localeCompare(b.id));
  const definitionDigest = digest({ resource, characters: closure.characters, animations: closure.animations,
    motionPresets: project.userMotionPresets?.filter(row => closure.motionPresetIds?.includes(row.id)),
    recipes: project.actionRecipes?.filter(row => closure.actionRecipeIds?.includes(row.id)),
    voiceProfiles: closure.voiceProfiles, assets });
  let media: SlotEvidence['media'] = 'unknown', mediaDigest: string | undefined;
  if (!closure.issues.length) {
    if (!assets.length) media = 'not-required';
    else {
      try {
        if (!(await verifyPinnedEpisodeAssets(root, assets)).length) {
          media = 'verified';
          mediaDigest = digest(assets.map(asset => ({ id: asset.id, sha256: asset.sha256 })));
        }
      } catch { /* evidence unavailable, do not invent equality */ }
    }
  }
  return { resourceId: id, name: named.name, libraryVersionId, definitionDigest, media, mediaDigest };
}

async function compareSlotVersions(old: { project: Project; root: string; bindings: Record<string, string> } | undefined,
  target: Project, targetRoot: string, proposed: Record<string, string>): Promise<SlotComparison[]> {
  const oldSlots = old?.project.seriesTemplate?.spec.slots ?? [];
  const newSlots = target.seriesTemplate!.spec.slots;
  const ids = new Set([...oldSlots, ...newSlots].map(slot => slot.id));
  return Promise.all([...ids].map(async slotId => {
    const oldSlot = oldSlots.find(slot => slot.id === slotId), newSlot = newSlots.find(slot => slot.id === slotId);
    const original = old && oldSlot && old.bindings[slotId] ? await slotVersionEvidence(old.project, old.root, oldSlot, old.bindings[slotId]!) : undefined;
    const next = newSlot && proposed[slotId] ? await slotVersionEvidence(target, targetRoot, newSlot, proposed[slotId]!) : undefined;
    let status: SlotComparison['status'] = 'unknown';
    if (old) {
      if (!oldSlot || !newSlot || oldSlot.kind !== newSlot.kind || oldSlot.label !== newSlot.label || old.bindings[slotId] !== proposed[slotId]) status = 'changed';
      else if (original && next) {
        if (original.definitionDigest !== next.definitionDigest || original.libraryVersionId !== next.libraryVersionId ||
            original.mediaDigest && next.mediaDigest && original.mediaDigest !== next.mediaDigest) status = 'changed';
        else if (original.media !== 'unknown' && next.media !== 'unknown') status = 'unchanged';
      }
    }
    return { slotId, label: newSlot?.label ?? oldSlot!.label, original, proposed: next, status };
  }));
}

type SceneTarget = z.infer<typeof TemplateSceneTargetSchema>;

function sceneMedia(project: Project, resource: ProjectResourceImportSelection) {
  const observed = new Map<string, Asset>();
  const closure = collectProjectResourceClosure(project, [resource], asset => observed.set(asset.id, asset));
  return { closure, assets: [...observed.values()] };
}

function templateSceneTargets(original: Project, target: Project, comparisons: SlotComparison[], notices: string[], row: Receipt) {
  const source = original.genesisScriptSources?.find(s => s.id === row.sourceId);
  const revisions = [...new Set([row.input.script, row.attempt.input.script])].map(script =>
    createHash('sha256').update(script).digest('hex'));
  const slots = target.seriesTemplate!.spec.slots;
  return comparisons.flatMap<SceneTarget>(comparison => {
    const slot = slots.find(item => item.id === comparison.slotId);
    const old = comparison.original, next = comparison.proposed;
    const prior = original.seriesTemplate?.spec.slots.find(item => item.id === comparison.slotId);
    if (!slot || prior?.kind !== slot.kind || !['background', 'prop', 'actor', 'voice'].includes(slot.kind) ||
        comparison.status === 'unchanged') return [];
    if (old?.media !== 'verified' || next?.media !== 'verified') {
      notices.push(slot.label + '：缺少可核对的素材，暂不能试用。');
      return [];
    }
    if (comparison.status !== 'changed') return [];
    const address = { slotId: slot.id, oldAssetId: old.resourceId, newAssetId: next.resourceId };
    if (slot.kind === 'voice') {
      // Resolve the approved line from the saved script, never by current shot order or a matching filename.
      const ordinal = slot.dialogueOrdinal;
      const matches = ordinal && ordinal === prior.dialogueOrdinal
        ? source?.shots.flatMap(s => s.dialogues.filter(line => revisions.some(key =>
          line.confirmationReceipt === stableReceiptJson([key, s.shotId, 'dialogue', ordinal])))
          .map(line => ({ shotId: s.shotId, dialogueId: line.dialogueId }))) : undefined;
      const baseline = matches?.length === 1 ? matches[0] : undefined;
      const shot = original.shots.find(s => s.id === baseline?.shotId);
      const line = shot?.dialogues.find(d => d.id === baseline?.dialogueId);
      const clip = shot?.audioClips.find(c => c.id === line?.audioClipId);
      const approved = inspectPreviewAudioAsset(target.assets.find(a => a.id === next.resourceId));
      const speaker = shot && line && resolveDialogueSpeakerLayer(shot, line);
      if (!shot || !line || speaker?.locked || line.voiceSplice || !clip || clip.assetId !== old.resourceId ||
          shot.dialogues.some(d => d.id !== line.id && d.audioClipId === clip.id) || !approved.ok) {
        notices.push(slot.label + '：无法核对这句对白的单段原声。');
        return [];
      }
      const range = resolveRecordingSourceRange(clip.offsetMs, audioClipSourceTimeMs(clip, clip.endMs), approved.asset.durationMs!);
      if (!range) {
        notices.push(slot.label + '：新录音无法覆盖已剪好的原声区间。');
        return [];
      }
      return [{ ...address, resourceKind: 'voice', shotId: shot.id, shotName: shot.name,
        ...(speaker && { layerId: speaker.id }), layerName: line.text, dialogueId: line.id,
        voiceClock: { startMs: clip.startMs, endMs: clip.endMs, sourceStartMs: range.startMs, sourceEndMs: range.endMs } }];
    }
    if (slot.kind === 'actor') {
      const { assets, closure } = sceneMedia(target, { kind: 'character', id: next.resourceId });
      if (closure.issues.length || !assets.length || assets.some(a => a.kind !== 'image' ||
        readImageSourceEvidence(target, a.id, 'project-use').status === 'restricted')) {
        notices.push(slot.label + '：新版角色画稿不完整或使用受限。');
        return [];
      }
      const from = original.characters.find(c => c.id === old.resourceId);
      const to = target.characters.find(c => c.id === next.resourceId);
      if (!from || !to) return [];
      return original.shots.flatMap(shot => {
        const instances = dialogueSpeakerCandidates(shot, from.id);
        // Removing one of two ambiguous speakers would silently make the other speak.
        if (instances.length === 2 && shot.dialogues.some(d => d.characterId === from.id && d.speakerLayerId === undefined))
          return [];
        return instances.filter(layer => !layer.locked &&
          !Object.values(shot.sharedSceneLink?.memberLayerIds ?? {}).includes(layer.id) &&
          characterFaceBindings(from, to, shot, layer))
          .map(layer => ({ ...address, resourceKind: 'actor' as const, shotId: shot.id, shotName: shot.name,
            layerId: layer.id, layerName: layer.name }));
      });
    }
    const oldAsset = original.assets.find(asset => asset.id === old.resourceId);
    const newAsset = original.assets.find(asset => asset.id === next.resourceId);
    const sourceAsset = target.assets.find(asset => asset.id === next.resourceId);
    if (oldAsset?.kind !== 'image' || sourceAsset?.kind !== 'image' || !sourceAsset.sha256 ||
        (oldAsset.id === sourceAsset.id && oldAsset.sha256 === sourceAsset.sha256)) return [];
    if (newAsset && newAsset.kind !== 'image') return [];
    const enrolled = newAsset?.sha256 === sourceAsset.sha256 && newAsset.width === sourceAsset.width &&
      newAsset.height === sourceAsset.height && newAsset.mimeType === sourceAsset.mimeType;
    // Existing byte-identical local selections retain their established path.
    // The selected version and exact resource authorize only this local
    // comparison, not an inferred license. Honor any explicit current restriction.
    if (!enrolled && readImageSourceEvidence(target, sourceAsset.id, 'project-use').status === 'restricted') {
      notices.push(slot.label + '：新版图片使用受限；未建立该候选，原分集不受影响。');
      return [];
    }
    return original.shots.flatMap(shot => shot.sharedSceneLink
      ? [] : shot.layers.filter(layer => layer.id !== shot.backgroundLayerId && !layer.locked && layer.source.kind === 'asset' && layer.source.assetId === oldAsset.id)
        .map(layer => ({ shotId: shot.id, shotName: shot.name, layerId: layer.id, layerName: layer.name,
          slotId: slot.id, oldAssetId: oldAsset.id, newAssetId: sourceAsset.id })));
  }).slice(0, 128);
}

/** Change just the selected instance. The caller owns the native Take transaction. */
function applySceneResource(project: Project, target: SceneTarget, resourceId: string, importedFaceIds?: ImportedFaceIds): Project {
  const { shotId, layerId, dialogueId } = target;
  if (target.resourceKind === 'voice') {
    const voice = inspectPreviewAudioAsset(project.assets.find(a => a.id === resourceId));
    if (!dialogueId || !target.voiceClock || !voice.ok || voice.asset.durationMs! < target.voiceClock.sourceEndMs)
      throw new Error('新录音没有覆盖已确认的原声区间。');
    const change = replaceAudioAssetInPlace(project, [{ kind: 'dialogue', shotId, dialogueId }], resourceId);
    if (change.applied.length !== 1) throw new Error('无法保留选定对白的原声区间。');
    const before = project.shots.find(s => s.id === shotId)!;
    return { ...change.project, shots: change.project.shots.map(shot => {
      if (shot.id !== shotId) return shot;
      const generated = shot.timelineEvents.filter(e => e.type === 'mouth-pose' && e.dialogueId === dialogueId && e.origin === 'generated');
      const retained = new Set(reconcileDialogueMouthPoses(before, { ...shot, timelineEvents: generated }).map(e => e.id));
      return { ...shot, timelineEvents: shot.timelineEvents.filter(e => !generated.includes(e) || retained.has(e.id)) };
    }) };
  }
  if (!layerId) throw new Error('选定的图层已变化。');
  if (target.resourceKind === 'actor') {
    // Follow the selected speaker only. Recordings stay attached to their original clips.
    const shot = project.shots.find(s => s.id === shotId)!;
    const layer = shot.layers.find(l => l.id === layerId)!;
    const from = project.characters.find(c => c.id === target.oldAssetId)!;
    const to = project.characters.find(c => c.id === resourceId)!;
    if (!characterFaceBindings(from, to, shot, layer, importedFaceIds)) throw new Error('新版角色无法核对手调表情或口型。');
    const dialogues = shot.dialogues.map(line => line.speakerLayerId === undefined &&
      resolveDialogueSpeakerLayer(shot, line)?.id === layerId ? { ...line, speakerLayerId: layerId } : line);
    const bound = { ...project, shots: project.shots.map(s => s.id === shotId ? { ...s, dialogues } : s) };
    return replaceCharacterDefinitionInPlace(bound, { shotId, layerId, targetCharacterId: resourceId, migrateDialogues: true, importedFaceIds }).project;
  }
  const change = replaceLayerSourceInPlace(project, [{ shotId, layerId }], { kind: 'asset', assetId: resourceId });
  if (change.applied.length !== 1) throw new Error('不能安全替换这一个选定图层。');
  return change.project;
}

async function roughCutMedia(root: string, project: Project, shotIds: ReadonlySet<string>, occurrenceShots: readonly Project['shots'][number][] = []) {
  const ids = new Set<string>(), missing = new Set<string>(), damaged = new Set<string>();
  const tracked = new Set<string>();
  for (const shot of new Set([...project.shots.filter(shot => shotIds.has(shot.id)), ...occurrenceShots])) {
    const recordings = new Set(shot.dialogues.flatMap(line =>
      line.voiceSplice?.clips.map(clip => clip.id) ?? (line.audioClipId ? [line.audioClipId] : [])));
    for (const clip of shot.audioClips) if (recordings.has(clip.id)) tracked.add(clip.assetId);
    for (const layer of shot.layers) if (layer.source.kind === 'asset') tracked.add(layer.source.assetId);
  }
  const assets = project.assets.filter(asset => tracked.has(asset.id));
  await Promise.all(assets.filter(asset => asset.kind !== 'audio').map(async asset => {
    if (await roughCutMediaReadable(root, asset.relativePath)) ids.add(asset.id);
  }));
  // Hash each referenced recording once with at most one open stream per episode.
  for (const asset of assets) {
    if (asset.kind !== 'audio') continue;
    const health = await inspectGenesisAsset(root, asset);
    if (health === 'ready') ids.add(asset.id);
    else if (health === 'damaged') damaged.add(asset.id);
    // Normal path resolution can also return null for a disallowed path.
    // Only confirmed ENOENT may authorize replacing a recorded clip.
    else if (health === 'missing' && await roughCutVoiceFileMissing(root, asset.relativePath)) missing.add(asset.id);
  }
  return Object.assign((id: string) => ids.has(id), {
    missing: (id: string) => missing.has(id), damaged: (id: string) => damaged.has(id),
  });
}

function assertUnusedEpisodeReworkKey(project: Project, input: Receipt['input'], operationId: string) {
  const scope = input.update?.scope;
  if (!input.update || !scope) return;
  const key = scope.operationId ?? operationId;
  const source = project.genesisScriptSources?.find(row => row.id === input.update?.sourceId);
  // The batch journal handles a true retry before admission. A newly admitted
  // request must not silently alias somebody else's scoped Genesis receipt.
  if (source?.reworkReceipts?.some(row => row.operationKey === key))
    throw new Error('此续作编号已关联已保存的局部返工；请使用原批次操作编号核对重试，或用新编号提交本次修改。');
}

function selectedRecordingIds(input: Receipt['input']) {
  return Object.values(input.audioByOrdinal ?? {}).flatMap(row => row.audioAssetId ? [row.audioAssetId] : []);
}

async function pinLegacyRecordings(root: string, project: Project, input: Receipt['input']) {
  if (!input.update) return;
  const selected = new Set(selectedRecordingIds(input));
  const versions: Record<string, string> = {};
  for (const asset of project.assets) {
    if (asset.kind !== 'audio' || asset.sha256 || !selected.has(asset.id)) continue;
    const evidence = await inspectGenesisAssetVersion(root, asset, true);
    if (evidence.health === 'ready' && evidence.sha256) versions[asset.id] = evidence.sha256;
  }
  return Object.keys(versions).length ? versions : undefined;
}

async function planEpisodeScript(scripts: GenesisScriptService, capture: Pick<Parameters<GenesisScriptService['plan']>[0],
  'project' | 'projectRoot' | 'baseRevision' | 'openInstanceId'>,
  work: Omit<Receipt['attempt'], 'fingerprint'>, phase: 'preview' | 'worker') {
  const { project } = capture;
  const { input, operationId } = work;
  assertUnusedEpisodeReworkKey(project, input, operationId);
  const slotInputs = seriesEpisodeScriptDefaults(project, Boolean(input.update));
  if (slotInputs.issues.length) throw new Error(slotInputs.issues.join('；'));
  const source = input.update ? project.genesisScriptSources?.find(row => row.id === input.update?.sourceId) : undefined;
  const baseDirection: Receipt['input']['direction'] = input.direction ?? (genesisUsesDirectorBaseline(project, source) ? undefined :
    source?.direction ?? (slotInputs.directorStyleId ? { styleId: slotInputs.directorStyleId,
      ...(hasActiveDirectorPreferences(project) && { preferences: { baseStyle: 'inherit' as const } }) } :
      !input.update && hasActiveDirectorPreferences(project) ? { styleId: 'restrained', preferences: { baseStyle: 'inherit' as const } } : undefined));
  if (input.episodeCamera && (!baseDirection || input.update))
    throw new Error('本集机位选项需要一个既有导演风格，且仅用于新排镜头。');
  const direction = baseDirection && input.episodeCamera ? {
    ...baseDirection, cameraChoices: { ...baseDirection.cameraChoices, episode: input.episodeCamera },
  } : baseDirection;
  const defaultRecipes = mergeEpisodeRecipeBindings(slotInputs.recipeByName, input.recipeByName);
  const audioByOrdinal: NonNullable<typeof input.audioByOrdinal> = { ...slotInputs.audioByOrdinal };
  const episode = project.seriesTemplate;
  const unboundSlots = episode?.spec.slots.flatMap(slot =>
    slot.kind === 'voice' && slot.required && slot.dialogueOrdinal !== undefined && !episode.resolved?.[slot.id]
      ? [{ ordinal: slot.dialogueOrdinal, label: slot.label }] : []) ?? [];
  if (!input.update) for (const { ordinal } of unboundSlots) audioByOrdinal[String(ordinal)] = { audioAssetId: null };
  for (const [ordinal, override] of Object.entries(input.audioByOrdinal ?? {}))
    audioByOrdinal[ordinal] = { ...audioByOrdinal[ordinal], ...override };
  let missingRecording: MissingDialogueRecording | undefined;
  const scope = input.update?.scope;
  const selectedRecordings = selectedRecordingIds(input);
  const unavailableRecordings = new Set(work.changedRecordings);
  const selectedLegacyVersions = new Map(Object.entries(work.legacyRecordings ?? {}));
  if (input.update) for (const id of new Set(selectedRecordings)) {
    if (unavailableRecordings.has(id)) continue;
    const recording = project.assets.find(asset => asset.id === id && asset.kind === 'audio');
    const expected = recording?.sha256 ?? selectedLegacyVersions.get(id);
    // Preview may inspect today's bytes. A worker must have admission evidence,
    // including after a restart or if an absent file has since reappeared.
    if (!recording || (phase === 'worker' && !expected) ||
      await inspectGenesisAsset(capture.projectRoot, { ...recording, sha256: expected }) !== 'ready')
      unavailableRecordings.add(id);
  }
  if (source && scope?.shotIds?.length === 1 && scope.dialogueIds?.length === 1 && selectedRecordings.length === 1) {
    const shot = project.shots.find(row => row.id === scope.shotIds![0]);
    const line = shot?.dialogues.find(row => row.id === scope.dialogueIds![0]);
    if (shot && line && source.shots.find(row => row.shotId === shot.id)?.dialogues.some(row => row.dialogueId === line.id)) {
      const hasMedia = await roughCutMedia(capture.projectRoot, project, new Set([shot.id]));
      const { state, clip } = roughCutVoiceEvidence(project, shot, line, hasMedia);
      if (state === 'repairable' && clip) {
        const replacementAssetId = selectedRecordings[0]!;
        if (!unavailableRecordings.has(replacementAssetId))
          missingRecording = { shotId: shot.id, dialogueId: line.id, clipId: clip.id, assetId: clip.assetId, replacementAssetId };
      }
    }
  }
  // A new batch continuation stays a new write even when it asks for the
  // same text as an older edit. Keep explicit Genesis identities intact.
  const update = input.update && scope && !scope.operationId
    ? { ...input.update, scope: { ...scope, operationId } } : input.update;
  const planned = scripts.plan({ ...capture, script: input.script, scene: input.scene,
    direction, audioByOrdinal: Object.keys(audioByOrdinal).length ? audioByOrdinal : undefined,
    recipeByName: defaultRecipes.size ? Object.fromEntries(defaultRecipes) : undefined, update }, missingRecording, unavailableRecordings, selectedLegacyVersions);
  if (!planned.ok) throw new Error(planned.message);
  return { planned, slotInputs, unboundSlots };
}

type OriginalDelivery = Pick<SeriesDeliveryService, 'inspectOriginalForEpisode'> | undefined;

/** Runs the existing two-phase Genesis planner on each independent native Project. The active editor is never switched. */
export class SeriesProductionService {
  hasActiveWorkers() { return this.workers.size > 0; }

  private readonly fileLocks = new Map<string, Promise<unknown>>();
  private readonly workers = new Map<string, Promise<void>>();
  // Only the current worker owns a batch journal while an episode is running.
  private readonly activeEpisodes = new Map<string, string>();
  private readonly priorityChanges = new Map<string, PriorityChange[]>();
  private readonly sceneImportRecovery = new Map<string, { intentDigest: string; recovery?: AssetImportSaveUncertain }>();
  constructor(private readonly directory: string, private readonly projects: ProjectService,
    private readonly editorOwns: (root: string) => boolean = () => false,
    private readonly coordinator?: ProjectOperationCoordinator,
    private readonly recoveryProfile?: string,
    private readonly originalDelivery?: () => OriginalDelivery | Promise<OriginalDelivery>,
    private readonly audioProbe?: AssetImportServiceOptions['audioProbe']) {}

  private file(batchId: string) { return path.join(this.directory, validId.parse(batchId).toLowerCase() + '.json'); }
  private read(batchId: string) { return readBoundedJsonFile(this.file(batchId), MAX_RECORD, Journal, 'Series production journal'); }
  private async write(journal: Journal) {
    const targetPath = this.file(journal.batchId);
    await writeDurableJsonFile(Journal.parse(journal), { targetPath, temporaryPath: targetPath + '.' + randomUUID() + '.tmp',
      maxBytes: MAX_RECORD, label: 'Series production journal' });
  }
  private lock<T>(id: string, action: () => Promise<T>): Promise<T> {
    id = id.toLowerCase();
    const head = this.fileLocks.get(id) ?? Promise.resolve();
    const result = head.catch(() => undefined).then(action);
    this.fileLocks.set(id, result);
    void result.finally(() => { if (this.fileLocks.get(id) === result) this.fileLocks.delete(id); }).catch(() => undefined);
    return result;
  }

  private lockBatch<T>(id: string, action: () => Promise<T>): Promise<T> {
    return this.lock(id, async () => {
      await mkdir(this.directory, { recursive: true });
      const key = portablePathKey(await realpath(this.directory)) + '\0' + id.toLowerCase();
      const release = await claimLocalProfileLease('series-batch', key).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE')
          throw new Error('另一桌面实例正在写入此批次；请查询原操作结果，再重试。', { cause: error });
        throw error;
      });
      try { return await action(); }
      finally { await release(); }
    });
  }

  private presetFile(id: string) { return path.join(this.directory, 'presets', validId.parse(id).toLowerCase() + '.json'); }
  private async loadPreset(id: string, seriesId: string) {
    const preset = await readBoundedJsonFile(this.presetFile(id), 4096, SeriesProductionPresetSchema, 'Series production preset');
    if (preset && (preset.id !== id || preset.scope.kind === 'series' && preset.scope.seriesId !== seriesId))
      throw new Error('该制作预设不属于当前系列。');
    return preset;
  }

  async command(action: SeriesBatchAction): Promise<SeriesBatchReceipt> {
    if (action.kind === 'inspect-portable-episode-check') return this.inspectPortableEpisode(action);

    if (action.kind === 'save-preset' || action.kind === 'read-preset') {
      if (!path.isAbsolute(action.templateRoot)) throw new Error('请给出模板绝对路径。');
      const spec = (await this.projects.readSeriesTemplate(action.templateRoot)).seriesTemplate!.spec;
      const id = action.kind === 'save-preset' ? action.preset.id : action.presetId;
      const preset = await this.lock('preset:' + id.toLowerCase(), async () => {
        const stored = await this.loadPreset(id, spec.seriesId);
        if (action.kind === 'read-preset') {
          if (!stored) throw new Error('制作预设不存在。');
          return stored;
        }
        const requested = SeriesProductionPresetSchema.parse(action.preset);
        if (requested.scope.kind === 'series' && requested.scope.seriesId !== spec.seriesId)
          throw new Error('该制作预设不属于当前系列。');
        if (stored && digest(stored) !== digest(requested))
          throw new Error('制作预设 ID 已存在，请另存新预设。');
        if (!stored) {
          const targetPath = this.presetFile(id);
          try {
            await writeDurableJsonFile(requested, { targetPath, temporaryPath: targetPath + '.' + randomUUID() + '.tmp',
              maxBytes: 4096, label: 'Series production preset', replaceExisting: false });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            const winner = await this.loadPreset(id, spec.seriesId);
            if (!winner || digest(winner) !== digest(requested))
              throw new Error('制作预设 ID 已存在，请另存新预设。', { cause: error });
            return winner;
          }
        }
        return stored ?? requested;
      });
      return { batchId: id, templateVersionId: spec.versionId, episodes: [], preset };
    }
    if (action.kind === 'pause') {
      const waiting = this.priorityChanges.get(action.batchId.toLowerCase());
      if (waiting) return new Promise<SeriesBatchReceipt>((resolve, reject) => waiting.push({
        execute: journal => this.pauseBatch(journal), resolve, reject,
      }));
      return this.lockBatch(action.batchId, async () => this.pauseBatch(await this.require(action.batchId)));
    }
    if (action.kind === 'urgent-episode') {
      const waiting = this.priorityChanges.get(action.batchId.toLowerCase());
      if (waiting) return new Promise<SeriesBatchReceipt>((resolve, reject) => waiting.push({ execute: journal => this.setUrgentEpisode(journal, action.episodeId), resolve, reject }));
      // Other processes must still acquire the existing batch lease. A change
      // never starts/retries work by itself.
      return this.lockBatch(action.batchId, async () => this.setUrgentEpisode(await this.require(action.batchId), action.episodeId));
    }
    if (action.kind === 'upgrade-projects') return this.lockBatch(action.batchId, async () =>
      this.upgradeProjects(await this.require(action.batchId), action.episodeIds));
    if (action.kind === 'preview-template-upgrade')
      return this.previewTemplateUpgrade(await this.require(action.batchId), action);
    if (action.kind === 'check-template-scene-import') return this.lockBatch(action.batchId, async () => {
      const journal = await this.require(action.batchId);
      const intent = journal.sceneImports?.find(row => row.operationId === action.operationId);
      if (!intent) throw new Error('找不到待核对的素材导入操作，未重新执行。');
      return this.checkSceneImport(journal, intent);
    });
    if (action.kind === 'copy-template-scene' || action.kind === 'adopt-template-scene') {
      return this.lockBatch(action.batchId, async () => {
        const journal = await this.require(action.batchId);
        const pending = journal.sceneImports?.find(row => row.episodeId === action.episodeId);
        // Neither a changed request nor repeated submission can start another
        // import while the old operation owns an unresolved result.
        if (pending) return this.sceneImportStatus(journal, pending, 'unknown', pending.actionDigest === digest(action)
          ? '请先核对原素材导入操作，未重新执行。' : '此分集仍有其他素材导入操作待核对，未执行新请求。');
        return this.copyTemplateScene(journal, action);
      });
    }
    if (action.kind === 'apply-template-upgrade') {
      const waiting = this.priorityChanges.get(action.batchId.toLowerCase());
      if (waiting) return new Promise<SeriesBatchReceipt>((resolve, reject) => waiting.push({
        execute: journal => this.applyTemplateUpgrade(journal, action), resolve, reject }));
      return this.lockBatch(action.batchId, async () => this.applyTemplateUpgrade(await this.require(action.batchId), action));
    }
    if (action.kind === 'quota') return this.lockBatch(action.batchId, async () => {
      const journal = await this.require(action.batchId);
      if (!journal.quota) throw new Error('此批次没有可操作的本地额度计划。');
      const quota = reviseSeriesQuota(journal.quota, action.operation);
      if (quota === journal.quota) return publicReceipt(journal);
      const next = { ...journal, quota };
      await this.write(next);
      return publicReceipt(next);
    });
    if (action.kind === 'submit' || action.kind === 'plan') {
      const request = SeriesBatchSubmissionSchema.parse(action.value);
      // A planning-only choice is not authority to admit a worker or write a journal.
      if (action.kind === 'submit' && request.brief?.assistantMode === 'assist')
        throw new Error('辅助模式只拟计划，不执行制作。请使用 plan；明确选择执行模式后再提交。');
      if (!path.isAbsolute(request.parentDirectory) || !path.isAbsolute(request.templateRoot))
        throw new Error('请给出模板和分集存放目录的绝对路径。');
      if (request.brief?.source === 'saved-episodes') throw new Error('此计划应从已保存的原批次读取。');
      const quota = request.quotaPolicy && initializeSeriesQuota(request.quotaPolicy,
        new Set(request.episodes.map(row => row.episode.episodeId)));
      const inspect = async (template: Project) => {
        const spec = template.seriesTemplate!.spec;
        const preset = request.presetId ? await this.loadPreset(request.presetId, spec.seriesId) : undefined;
        if (request.presetId && !preset) throw new Error('制作预设不存在。');
        const episodes = preset ? request.episodes.map(row => ({
          ...row, productionPolicy: row.productionPolicy ?? preset.choices.productionPolicy,
        })) : request.episodes;
        const brief = request.brief ? SeriesProductionBriefSchema.parse({
          ...request.brief,
          freedom: request.brief.freedom ?? preset?.choices.freedom,
          deliverables: request.brief.deliverables ?? preset?.choices.deliverables,
        }) : undefined;
        const planning = brief ? assessSeriesProduction(brief, spec.slots,
          [...episodes].sort((a, b) => a.episode.productionOrder - b.episode.productionOrder).map(row => {
            try {
              return inspectPlannedEpisode(template, row);
            } catch (error) {
              return { episode: { episodeId: row.episode.episodeId, name: row.name, status: 'blocked' as const,
                shots: [], notices: [message(error)], resourceNeeds: [], productionPolicy: row.productionPolicy } };
            }
          })) : undefined;
        return { episodes, planning };
      };
      if (action.kind === 'plan') {
        const template = await this.projects.readSeriesTemplate(request.templateRoot);
        return { batchId: request.batchId, templateVersionId: template.seriesTemplate!.spec.versionId, episodes: [], planning: (await inspect(template)).planning };
      }
      return this.admitBatch(request.batchId, async () => {
        const existing = await this.read(request.batchId), fingerprint = digest(request);
        if (existing) {
          if (existing.fingerprint !== fingerprint) throw new Error('该批次 ID 对应的是另一份输入。');
          // Replaying an accepted request only retrieves its persisted receipt.
          // A reconnect must not turn an unfinished or unconfirmed operation
          // into a new worker admission; continuing requires explicit recover.
          return { receipt: publicReceipt(existing), admitted: false };
        }
        const template = await this.projects.readSeriesTemplate(request.templateRoot);
        const templateVersionId = template.seriesTemplate!.spec.versionId;
        const { episodes: effective, planning } = await inspect(template);
        const byId = new Map(effective.map(row => [row.episode.episodeId, row]));
        const ranked = planning ? planning.episodes.map(plan => byId.get(plan.episodeId)!) : effective;
        const episodes: Receipt[] = ranked.map((row, index) => {
          const stale = row.episode.templateVersionId !== undefined && row.episode.templateVersionId !== templateVersionId;
          return { ...row, episode: planning ? { ...row.episode, productionOrder: index + 1 } : row.episode,
            state: stale ? 'failed' : 'pending', pastOperations: [],
            ...(stale ? { notices: ['系列模板版本已变化，请重新预览后提交这一集。'] } : {}),
            attempt: { operationId: row.episode.operationId, input: row.input, fingerprint: digest(row.input) } };
        });
        const record: Journal = { batchId: request.batchId, fingerprint, parentDirectory: request.parentDirectory,
          templateRoot: request.templateRoot, templateVersionId, templateSignature: digest(template), templateVersion: template.seriesTemplate!.spec.version,
          seriesIdentity: { seriesId: template.seriesTemplate!.spec.seriesId, templateId: template.seriesTemplate!.spec.templateId }, episodes, planning, quota };
        await this.write(record);
        return { receipt: publicReceipt(record), admitted: true };
      });
    }
    if (action.kind === 'preview-prop' || action.kind === 'fill-prop') {
      const value = action.value;
      return this.lockBatch(value.batchId, async () => {
        const journal = await this.require(value.batchId);
        const row = journal.episodes.find(item => item.episode.episodeId === value.episodeId);
        if (!row?.projectRoot || !row.projectId || !row.sourceId || needsSaveProof(row) || this.workers.has(value.batchId.toLowerCase()))
          throw new Error('请先核对并完成这个分集的后台保存。');
        const root = row.projectRoot, projectId = row.projectId;
        const original = row.gaps?.find(gap => gap.kind === 'prop' && gap.shotId === value.shotId &&
          gap.block === value.block && gap.item === value.item);
        if (!original || original.status !== 'substitute' && original.status !== 'missing')
          throw new Error('没有可自动回填的原道具缺项，请在原镜头内核对。');
        const inspect = async (project: Project) => {
          const shot = project.shots.find(item => item.id === value.shotId);
          const source = project.genesisScriptSources?.find(item => item.id === row.sourceId);
          if (project.id !== projectId || !shot || !source?.shots.some(item => item.shotId === shot.id) ||
            project.updatedAt !== value.expectedProjectUpdatedAt || project.shotFinals?.some(final => final.shotId === shot.id) ||
            shot.sharedSceneLink || project.shotSplitReceipts?.some(record => record.leftId === shot.id || record.rightId === shot.id))
            throw new Error('已保存工程或镜头已变化，或关联定稿／共享布景，请重新检查原镜头。');
          const fills = source.roughCutPropFills?.filter(fill => fill.episodeId === value.episodeId) ?? [];
          const binding = roughCutPropBinding(project, original, fills);
          const linkedLayer = original.layerId ?? binding?.layerId;
          const layer = linkedLayer ? shot.layers.find(item => item.id === linkedLayer) : undefined;
          const linkedAssetId = layer?.source.kind === 'asset' ? layer.source.assetId : undefined;
          const linkedImage = project.assets.find(asset => asset.id === linkedAssetId && asset.kind === 'image');
          const readableImageId = linkedImage && await roughCutMediaReadable(root, linkedImage.relativePath) ? linkedImage.id : undefined;
          const gap = checkSavedRoughCutGaps(project, [original], id => id === readableImageId, fills)[0];
          const asset = project.assets.find(item => item.id === value.assetId);
          if (!gap || gap.status !== original.status || asset?.kind !== 'image' ||
            normalizeSceneResourceName(asset.name) !== normalizeSceneResourceName(gap.label))
            throw new Error('缺项已变化、已补齐，或目标不是已导入的原道具图片。');
          const assetPath = await resolveProjectAssetPath(root, asset.relativePath);
          const assetFile = assetPath && await lstat(assetPath).catch(() => null);
          if (!assetFile || !assetFile.isFile() || !assetFile.size) throw new Error('道具文件当前不可用。');
          const ownedAssetId = binding?.assetId ?? original.substituteAssetId;
          if (linkedLayer && (!layer || layer.source.kind !== 'asset' || layer.source.assetId !== ownedAssetId))
            throw new Error('道具图层或来源已手动修改，不覆盖。');
          const preview = digest([project, value.batchId, value.episodeId, value.shotId, value.block, value.item, value.assetId, assetFile.size, assetFile.mtimeMs, assetFile.ctimeMs]);
          const takeId = project.shotTakes?.find(set => set.shotId === shot.id)?.activeId;
          return { source, layer, preview, takeId, label: gap.label };
        };
        const project = (await this.projects.openReadOnly(root)).project;
        const planned = await inspect(project);
        const receipt = { episodeId: value.episodeId, shotId: value.shotId, layerId: planned.layer ? planned.layer.id : undefined,
          savedAt: project.updatedAt, assetId: value.assetId, label: planned.label, preview: planned.preview,
          placement: planned.layer ? 'retain-transform' as const : 'add-missing' as const };
        if (action.kind === 'preview-prop') return { ...publicReceipt(journal), propFill: receipt };
        if (this.editorOwns(root)) throw new Error('请先保存并关闭原编辑器。');
        const saved = await this.projects.transact(root, async transaction => {
          const current = transaction.existingDocument.project;
          const currentPlan = await inspect(current);
          if (currentPlan.preview !== action.value.preview || this.editorOwns(root))
            throw new Error('预览已经过期；原手工修改保留，请重新预览后提交。');
          let next: Project;
          let layerId: string;
          if (currentPlan.layer) {
            const updated = replaceLayerSourceInPlace(current, [{ shotId: value.shotId, layerId: currentPlan.layer.id }],
              { kind: 'asset', assetId: value.assetId });
            if (!updated.applied.length) throw new Error(updated.skipped[0]?.reason ?? '该道具不能原位替换。');
            next = updated.project;
            layerId = currentPlan.layer.id;
          } else {
            const staging = original.position ?? { x: current.width / 2, y: current.height / 2 };
            const created = new LayerService().createFromAsset(current, value.shotId, { version: 2, type: 'asset-image',
              assetId: value.assetId, position: staging });
            layerId = created.layer.id;
            next = created.project;
          }
          const link = { episodeId: value.episodeId, shotId: value.shotId, block: value.block, item: value.item,
            layerId, assetId: value.assetId, takeId: currentPlan.takeId };
          // Persist the slot and physical layer in the same native save, including in-place replacements.
          next = { ...next, genesisScriptSources: next.genesisScriptSources?.map(source =>
            source.id !== currentPlan.source.id ? source : { ...source,
              roughCutPropFills: [...(source.roughCutPropFills ?? []).filter(fill => !(fill.episodeId === link.episodeId &&
                fill.shotId === link.shotId && fill.block === link.block && fill.item === link.item &&
                fill.takeId === link.takeId)), link] }) };
          const document = await transaction.save(preserveShotTakes(current, next), undefined, () => { if (this.editorOwns(root)) throw new Error('分集已在编辑器打开。'); });
          return { document, layerId };
        });
        return { ...publicReceipt(journal), propFill: { ...receipt, layerId: saved.layerId, savedAt: saved.document.project.updatedAt } };
      });
    }
    if (action.kind === 'preview-continue') {
      const value = SeriesBatchContinueSchema.parse(action.value);
      const journal = await this.require(value.batchId);
      const row = journal.episodes.find(item => item.episode.episodeId === value.episodeId);
      if (!row?.projectRoot || !row.projectId || needsSaveProof(row)) throw new Error('该分集没有已确认的保存版本。');
      const root = row.projectRoot, project = (await this.projects.openReadOnly(root)).project;
      if (project.id !== row.projectId || project.updatedAt !== value.expectedProjectUpdatedAt)
        throw new Error('已保存工程已变化，请重新核对版本。');
      if (!row.sourceId || value.input.update?.sourceId !== row.sourceId || !value.input.update.scope)
        throw new Error('预览必须明确指定这份已保存的剧本来源和局部返工范围。');
      const snapshot = (candidate: string) => candidate === root ? { project, revision: 0, openInstanceId: 1 } : null;
      const importer = new AssetImportService({ projectService: this.projects, getCurrentProjectSnapshot: snapshot });
      const scripts = new GenesisScriptService({ projects: this.projects, importer, getSnapshot: snapshot, getSavedProject: () => project,
        settleRecoveredSave: () => false });
      const { planned } = await planEpisodeScript(scripts, { project, projectRoot: root, baseRevision: 0, openInstanceId: 1 },
        value, 'preview');
      const update = planned.update;
      if (!update) throw new Error('没有可预览的局部返工。');
      return { ...publicReceipt(journal), continuation: { episodeId: value.episodeId, savedAt: project.updatedAt,
        rows: update.rows.slice(0, 120).map(({ kind, label, status, shotId, targetId, details }) => ({
          kind, label: label.slice(0, 500), status, shotId, targetId, details: details?.slice(0, 8).map(item => item.slice(0, 500)),
        })), hasConflicts: update.hasIssues, changed: update.changed } };
    }
    if (action.kind === 'continue') {
      const value = SeriesBatchContinueSchema.parse(action.value);
      return this.admitBatch(value.batchId, async () => {
        const journal = await this.require(value.batchId);
        const row = journal.episodes.find(item => item.episode.episodeId === value.episodeId);
        if (!row || !row.projectRoot) throw new Error('该分集没有已保存的工程，无法局部续作。');
        const fingerprint = digest([value.input, value.expectedProjectUpdatedAt]);
        const previous = row.pastOperations.find(item => item.id === value.operationId);
        if (row.attempt.operationId === value.operationId || previous) {
          if ((previous?.fingerprint ?? row.attempt.fingerprint) !== fingerprint) throw new Error('此操作 ID 的请求内容不同。');
          const receipt = publicReceipt(journal);
          if (!previous) return { receipt, admitted: false };
          const result = previous.result;
          if (!result) throw new Error('旧记录没有该操作的保存回执；请核对原工程，不会重复执行。');
          return { receipt: { ...receipt, episodes: receipt.episodes.map(item => item.episodeId === value.episodeId
            ? { ...episodeReceiptIdentity(row), templateVersionId: templatePin(journal, row).templateVersionId, operationId: previous.id, ...result } : item) }, admitted: false };
        }
        if (journal.paused) throw new Error('批次已暂停，请先明确恢复原批次。');
        if (needsSaveProof(row)) throw new Error('上次保存结果待核对，请先恢复待运行分集。');
        // Admission and the worker read the same lock. A queued admission must
        // never replace an accepted operation before the worker gets its turn.
        if (row.state === 'pending' || row.state === 'running' || this.workers.has(journal.batchId.toLowerCase()))
          throw new Error('这批分集仍在结算；请保留候选，再次查询已保存版本。');
        if (row.pastOperations.length >= 32) throw new Error('此分集续作记录已达上限。');
        if (this.editorOwns(row.projectRoot)) throw new Error('请先保存并关闭这一集的编辑器，再续作同一份工程。');
        const project = (await this.projects.openReadOnly(row.projectRoot)).project;
        if (project.id !== row.projectId || project.updatedAt !== value.expectedProjectUpdatedAt) throw new Error('已保存工程已变化，请重新核对版本。');
        if (row.sourceId && (value.input.update?.sourceId !== row.sourceId || !value.input.update.scope))
          throw new Error('已有作品的续作必须指定原剧本来源和局部返工范围。');
        assertUnusedEpisodeReworkKey(project, value.input, value.operationId);
        row.pastOperations.push({ id: row.attempt.operationId, fingerprint: row.attempt.fingerprint,
          result: SettledOperation.parse({ state: row.state, projectUpdatedAt: row.projectUpdatedAt, sourceId: row.sourceId }) });
        row.attempt = { operationId: value.operationId, input: value.input, fingerprint, expectedProjectUpdatedAt: value.expectedProjectUpdatedAt,
          legacyRecordings: await pinLegacyRecordings(row.projectRoot, project, value.input) };
        row.state = 'pending';
        row.pendingToken = undefined;
        row.uncertainty = undefined;
        row.plannedComplete = undefined;
        row.priorSignature = digest(project);
        await this.write(journal);
        return { receipt: publicReceipt(journal), admitted: true };
      });
    }
    if (action.kind === 'recover') return this.admitBatch(action.batchId, async () => {
      const journal = await this.require(action.batchId);
      const uncreated = journal.episodes.filter(row => row.state === 'failed' &&
        !row.projectRoot && !row.projectId && !row.sourceId && !row.pendingToken);
      const retryable = uncreated.filter(row => row.retryMissingPinnedAsset);
      // Legacy journals only recorded prepublication diagnostics. Match
      // the exact root, frozen template, and an actual required dependency.
      const destination = (row: Receipt) => path.resolve(journal.parentDirectory.trim(), row.name.trim() + PROJECT_ROOT_EXTENSION);
      const pinnedFailure = (root: string, diagnostic: string, assetPath: string) =>
        [`Cannot copy required Project asset: ${assetPath}`,
          `固定素材与登记内容不一致：${assetPath}`, `找不到固定素材：${assetPath}`]
          .some(expected => diagnostic === `Cannot create project at ${root}: ${expected}`);
      const legacy = uncreated.filter(row => !row.retryMissingPinnedAsset && row.notices?.length === 1 &&
        row.notices[0]?.startsWith(`Cannot create project at ${destination(row)}: `));
      for (const row of legacy) {
        const pin = templatePin(journal, row);
        const template = await this.projects.readSeriesTemplate(pin.templateRoot).catch(() => null);
        if (!template || digest(template) !== pin.templateSignature) continue;
        const root = destination(row);
        const absent = await lstat(root).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
        if (!absent) continue;
        try {
          const planned = planSeriesEpisode(template, { ...row.episode,
            templateVersionId: row.episode.templateVersionId ?? templatePin(journal, row).templateVersionId },
          { deferUnboundVoice: row.attempt.input.allowPartial });
          if (planned.project && pinnedEpisodeAssets(planned, row.attempt.input).some(asset =>
            pinnedFailure(root, row.notices![0]!, asset.relativePath))) retryable.push(row);
        } catch { /* unreadable old evidence cannot authorize a retry */ }
      }
      for (const row of retryable) {
        row.state = 'pending';
        row.retryMissingPinnedAsset = true;
      }
      const wasPaused = journal.paused;
      journal.paused = undefined;
      if (retryable.length || wasPaused) await this.write(journal);
      return { receipt: publicReceipt(journal), admitted: true };
    });
    const journal = await this.require(action.batchId);
    if (action.kind === 'takeover') return this.inspectTakeover(journal, action);
    if (action.kind === 'prepare-portable-episode-check') return this.preparePortableEpisode(journal, action);
    if (action.kind === 'plan-existing') {
      if (action.brief.source !== 'saved-episodes') throw new Error('请选择从已保存的原批次规划。');
      const parts = await Promise.all(journal.episodes.map(async row => {
        if (row.projectRoot && row.projectId && !needsSaveProof(row)) {
          const project = (await this.projects.openReadOnly(row.projectRoot).catch(() => null))?.project;
          const state = project?.seriesTemplate;
          if (project?.id === row.projectId && state?.episode?.episodeId === row.episode.episodeId &&
            state.spec.versionId === templatePin(journal, row).templateVersionId)
            return { ...inspectSavedEpisode(project, row.episode.episodeId, row.name, row.productionPolicy), slots: state.spec.slots };
        }
        return { episode: { episodeId: row.episode.episodeId, name: row.name, status: 'blocked' as const,
          shots: [], notices: ['没有已确认的原分集工程。'], resourceNeeds: [], productionPolicy: row.productionPolicy }, slots: undefined };
      }));
      return { ...publicReceipt(journal), planning: assessSeriesProduction(action.brief,
        parts.find(row => row.slots)?.slots ?? [], parts) };
    }
    if (action.kind === 'review-cuts') {
      const episodes = await Promise.all(journal.episodes.map(async (row): Promise<SeriesCutReview['episodes'][number]> => {
        const info = { episodeId: row.episode.episodeId, name: row.name, state: row.state };
        const unverified = { ...info, coverage: 'unverified' as const, gaps: [] };
        if (needsSaveProof(row)) return { ...unverified, recovery: 'verify-first' };
        const recovery = row.state === 'pending' ? 'resume-local' as const : 'not-pending' as const;
        if (!row.projectRoot || !row.projectId || !row.sourceId) return { ...unverified, recovery };
        const document = await this.projects.openReadOnly(row.projectRoot).catch(() => null);
        const project = document?.project, template = project?.seriesTemplate;
        if (!project || project.id !== row.projectId || template?.episode?.episodeId !== row.episode.episodeId ||
            template.spec.versionId !== templatePin(journal, row).templateVersionId) return { ...unverified, recovery: 'verify-first' };
        const source = project.genesisScriptSources?.find(item => item.id === row.sourceId);
        const authored = new Set(source?.shots.map(shot => shot.shotId));
        const shotIds = project.shots.filter(shot => authored.has(shot.id)).map(shot => shot.id);
        if (!source) return { ...unverified, recovery };
        const sceneSelection = action.sceneEpisodeId === row.episode.episodeId ? roughCutSceneSelection(project, source) : undefined;
        const targets = savedRoughCutGapTargets(project, row.gaps ?? [], source);
        const hasMedia = await roughCutMedia(document!.projectRoot, project,
          new Set(targets.flatMap(gap => gap.shotId ? [gap.shotId] : [])), sceneSelection?.spans.map(span => span.shot));
        const sceneCoverage = sceneSelection ? readRoughCutSceneCoverage(project, sceneSelection, hasMedia) : undefined;
        if (!shotIds.length) return { ...unverified, recovery, ...(sceneCoverage && { sceneCoverage }) };
        const gaps = checkSavedRoughCutGaps(project, targets, hasMedia,
          source.roughCutPropFills?.filter(fill => fill.episodeId === row.episode.episodeId));
        return { ...info, recovery, cut: { kind: 'editable-rough-cut', projectId: project.id, projectRoot: document!.projectRoot,
          savedAt: project.updatedAt, shotIds }, ...(sceneCoverage && { sceneCoverage }), coverage: row.gaps ? 'tracked' : 'unverified',
          gaps: gaps.slice(0, MAX_ROUGH_CUT_GAPS),
          omittedGaps: Math.max(0, gaps.length - MAX_ROUGH_CUT_GAPS),
          // Older totals have no kind breakdown. Report their uncertainty
          // separately without treating them as additional current gaps.
          historicalOmittedGaps: row.historicalOmittedGaps ?? row.omittedGaps ?? 0,
          localProps: project.assets.flatMap(asset => asset.kind === 'image' && row.gaps?.some(gap => gap.kind === 'prop' &&
            normalizeSceneResourceName(gap.label) === normalizeSceneResourceName(asset.name))
            ? [{ id: asset.id, name: asset.name }] : []).slice(0, 100) };
      }));
      const restart = await Promise.all((action.operations ?? []).map(async ({ episodeId, operationId }): Promise<
        SeriesCutReview['restart'][number]> => {
        const unknown = { episodeId, operationId, status: 'unverified' as const, units: [], eligible: [] };
        const cut = episodes.find(item => item.episodeId === episodeId)?.cut;
        if (!cut || !this.recoveryProfile) return unknown;
        try {
          const checkpoint = await createProductionRecoveryStore(this.recoveryProfile).read(operationId);
          if (!checkpoint || checkpoint.projectId !== cut.projectId || checkpoint.root !== await productionRoot(cut.projectRoot))
            return unknown;
          const project = (await this.projects.openReadOnly(cut.projectRoot)).project;
          if (project.id !== cut.projectId || project.updatedAt !== cut.savedAt) return unknown;
          const director = createDirectorReviewStore(this.recoveryProfile);
          const { data } = await inspectProductionRestart(checkpoint, project,
            reviewId => director.get(cut.projectId, cut.projectRoot, reviewId));
          return { episodeId, operationId, status: data.status, eligible: data.eligible, conditional: data.conditional,
            units: data.units.map(row => ({ id: row.id, state: row.state,
              ...('step' in row && { shotIds: row.step?.shotIds }),
              ...(row.blockedBy && { blockedBy: row.blockedBy }),
              ...('conflict' in row && { conflict: row.conflict }),
              ...('exportEvidence' in row && { exportEvidence: row.exportEvidence }),
              jobId: ('original' in row ? row.original?.jobId : undefined) ?? ('output' in row ? row.output?.jobId : undefined),
            })) };
        } catch { return unknown; }
      }));
      const delivery = action.deliveries && await this.originalDelivery?.();
      const deliveries = action.deliveries && await Promise.all(action.deliveries.map(async query => {
        const cut = episodes.find(row => row.episodeId === query.episodeId)?.cut;
        if (!cut) return missingOriginalSeriesDelivery(query, 'not-linked');
        if (!delivery) return missingOriginalSeriesDelivery(query, 'queue-unavailable');
        return delivery.inspectOriginalForEpisode(query, cut).catch(() => missingOriginalSeriesDelivery(query, 'queue-unavailable'));
      }));
      return { ...publicReceipt(journal), review: { episodes, localProviderCalls: 0, untrackedSpend: 'unknown', restart,
        ...(deliveries ? { deliveries } : {}) } };
    }
    if (action.kind === 'inspect-episode') {
      const row = journal.episodes.find(item => item.episode.episodeId === action.episodeId);
      if (!row?.projectRoot || !row.projectId || needsSaveProof(row)) throw new Error('分集没有可续作的已确认版本。');
      const project = (await this.projects.openReadOnly(row.projectRoot)).project;
      if (project.id !== row.projectId) throw new Error('分集路径已指向其他工程，未读取内容。');
      const source = project.genesisScriptSources?.find(item => item.id === row.sourceId);
      if (row.sourceId && !source) throw new Error('分集原剧本来源已经不存在。');
      const media = await roughCutMedia(row.projectRoot, project, new Set(source?.shots.map(shot => shot.shotId)));
      const shots = (source?.shots ?? []).flatMap(owned => {
        const shot = project.shots.find(item => item.id === owned.shotId);
        if (!shot) return [];
        const ids = new Set(owned.dialogues.map(line => line.dialogueId));
        return [{ id: shot.id, name: shot.name, dialogues: shot.dialogues.filter(line => ids.has(line.id))
          .map(line => {
            const evidence = roughCutVoiceEvidence(project, shot, line, media);
            return { id: line.id, text: line.text, hasRecording: evidence.state === 'playable' || evidence.state === 'conflict',
              recordingIssue: evidence.detail };
          }) }];
      });
      const recordings = await Promise.all(project.assets.filter(asset => asset.kind === 'audio' && asset.durationMs &&
        asset.metadata?.status !== 'error' && !media.damaged(asset.id)).map(async asset => await roughCutMediaReadable(row.projectRoot!, asset.relativePath)
        ? { id: asset.id, name: asset.name } : null));
      return { ...publicReceipt(journal), editing: { episodeId: action.episodeId, savedAt: project.updatedAt, sourceId: source?.id,
        shots, recordings: recordings.filter(row => row !== null) } };
    }
    return publicReceipt(journal);
  }

  private async previewTemplateUpgrade(journal: Journal, action: Extract<SeriesBatchAction, { kind: 'preview-template-upgrade' | 'apply-template-upgrade' }>): Promise<SeriesBatchReceipt> {
    if (!path.isAbsolute(action.templateRoot)) throw new Error('请选择版本化系列模板绝对路径。');
    const target = await this.projects.readSeriesTemplate(action.templateRoot);
    const spec = target.seriesTemplate!.spec;
    const original = journal.seriesIdentity ?? await this.projects.readSeriesTemplate(journal.templateRoot)
      .then(project => {
        if (digest(project) !== journal.templateSignature) throw new Error('原模板证据不再可核对。');
        return project.seriesTemplate!.spec;
      });
    if (!original || spec.seriesId !== original.seriesId || spec.templateId !== original.templateId || spec.versionId !== action.expectedVersionId)
      throw new Error('新版模板不属于原系列模板或所选版本已变化。');
    const ids = action.scope.kind === 'selected' ? new Set(action.scope.episodeIds) : undefined;
    if (ids && [...ids].some(id => !journal.episodes.some(row => row.episode.episodeId === id))) throw new Error('所选分集不属于原批次。');
    const active = this.activeEpisodes.get(journal.batchId.toLowerCase());
    const rows: NonNullable<SeriesBatchReceipt['templateUpgrade']>['rows'] = [];
    const eligiblePins = [];
    for (const row of journal.episodes) {
      const episodeId = row.episode.episodeId;
      if (ids && !ids.has(episodeId)) continue;
      const pin = templatePin(journal, row);
      const root = path.resolve(journal.parentDirectory.trim(), row.name.trim() + PROJECT_ROOT_EXTENSION);
      const absent = await lstat(root).then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT');
      const eligible = absent && active !== episodeId && (row.state === 'pending' || row.state === 'failed') &&
        !row.projectRoot && !row.projectId && !row.sourceId && !row.pendingToken && !row.priorSignature && !row.pastOperations.length &&
        row.attempt.operationId === row.episode.operationId;
      if (!ids && !eligible) continue;
      const proposed = planSeriesEpisode(target, { ...row.episode, templateVersionId: spec.versionId },
        { deferUnboundVoice: row.attempt.input.allowPartial });
      const notices = [...proposed.issues, ...proposed.missing.map(slot => '缺少槽位：' + slot.label)];
      let oldBindings: Record<string, string> | undefined;
      let oldVersion = pin.templateVersion;
      let oldResource: { project: Project; root: string; bindings: Record<string, string> } | undefined;
      if (row.projectRoot && row.projectId) {
        const document = await this.projects.openReadOnly(row.projectRoot).catch(() => null);
        if (document?.project.id === row.projectId && document.project.seriesTemplate?.spec.versionId === pin.templateVersionId &&
          document.project.seriesTemplate?.episode?.episodeId === episodeId) {
          oldBindings = document.project.seriesTemplate.resolved;
          oldVersion ??= document.project.seriesTemplate.spec.version;
          if (oldBindings) oldResource = { project: document.project, root: row.projectRoot, bindings: oldBindings };
        }
      } else {
        const old = await this.projects.readSeriesTemplate(pin.templateRoot).catch(() => null);
        if (old && digest(old) === pin.templateSignature) {
          oldBindings = planSeriesEpisode(old, { ...row.episode, templateVersionId: pin.templateVersionId },
            { deferUnboundVoice: row.attempt.input.allowPartial }).resolved;
          oldVersion ??= old.seriesTemplate!.spec.version;
          oldResource = { project: old, root: pin.templateRoot, bindings: oldBindings };
        }
      }
      if (!oldBindings) notices.push('原绑定无可核对证据。');
      const sameVersion = pin.templateVersionId === spec.versionId;
      if (sameVersion) notices.push('已是所选版本；同版本内容替换不能作为升级。');
      const notNewer = oldVersion === undefined || spec.version <= oldVersion;
      if (notNewer) notices.push('无法证明所选模板是更高版本。');
      let blocked = !proposed.project || sameVersion || notNewer;
      if (eligible && !blocked) {
        try {
          const unverified = await verifyPinnedEpisodeAssets(action.templateRoot, pinnedEpisodeAssets(proposed, row.attempt.input));
          if (unverified.length) { blocked = true; notices.push('新版必要素材缺少可核对哈希：' + unverified.join('、')); }
        } catch (error) { blocked = true; notices.push(message(error)); }
      }
      const disposition = !eligible ? 'read-only' : blocked ? 'blocked' : 'eligible';
      if (!eligible) notices.push('已开始或原工程身份待核对；只比较，不改写。');
      const slotComparisons = await compareSlotVersions(oldResource, target, action.templateRoot, proposed.resolved);
      const comparisonTargets = !eligible && row.projectId && oldResource && !sameVersion && !notNewer
        ? templateSceneTargets(oldResource.project, target, slotComparisons, notices, row) : undefined;
      rows.push({ ...(comparisonTargets?.length && { comparisonTargets, savedDigest: digest(oldResource!.project) }),
        episodeId, fromVersionId: pin.templateVersionId, disposition, oldBindings, proposedBindings: proposed.resolved, notices, slotComparisons });
      if (eligible) eligiblePins.push({ episodeId, row, pin });
    }
    const token = digest({ batchId: journal.batchId, templateRoot: path.resolve(action.templateRoot), target: digest(target), scope: action.scope, rows, eligiblePins });
    return { ...publicReceipt(journal), templateUpgrade: { token, targetSignature: digest(target), targetVersionId: spec.versionId, rows } };
  }

  private sceneImportStatus(journal: Journal, intent: SceneImportIntent,
    status: 'unknown' | 'not-committed' | 'committed', text: string): SeriesBatchReceipt {
    return { ...publicReceipt(journal), templateSceneImportCheck: { operationId: intent.operationId, status, message: text } };
  }

  private async clearSceneImport(journal: Journal, intent: SceneImportIntent, committed = false) {
    const remaining = journal.sceneImports?.filter(row => row.operationId !== intent.operationId);
    const next = { ...journal, sceneImports: remaining?.length ? remaining : undefined };
    // Commit the comparison in the same journal update that retires the native import.
    // A restart or recovery can resume it without recreating a candidate.
    if (committed && intent.target.resourceKind && intent.expected && intent.templateRoot) {
      const copy = intent.kind === 'copy-template-scene';
      const proofs = (journal.sceneComparisons ?? []).filter(p => p.episodeId !== intent.episodeId ||
        (copy && p.originalSavedDigest === intent.originalSavedDigest && p.target.slotId !== intent.target.slotId));
      if (copy) proofs.push({ episodeId: intent.episodeId, originalProjectId: intent.originalProjectId,
        originalSavedDigest: intent.originalSavedDigest, targetVersionId: intent.targetVersionId, targetSignature: intent.targetSignature,
        target: intent.target, candidateProjectRoot: intent.destination, candidateProjectId: intent.destinationProjectId,
        originalWritten: false, qualification: 'isolated-editable-scene-not-rendered', templateRoot: intent.templateRoot,
        candidateSavedDigest: intent.expected.digest, mediaIds: [intent.expected.assetId, ...intent.expected.additionalAssetIds ?? []] });
      next.sceneComparisons = proofs.length ? proofs : undefined;
    }
    await this.write(next);
    journal.sceneComparisons = next.sceneComparisons;
    journal.sceneImports = next.sceneImports;
    this.sceneImportRecovery.delete(intent.operationId);
  }

  private async checkSceneImport(journal: Journal, intent: SceneImportIntent): Promise<SeriesBatchReceipt> {
    const unknown = (text: string) => this.sceneImportStatus(journal, intent, 'unknown', text);
    const root = intent.destination;
    try {
      const sameDestination = () => !this.editorOwns(root) &&
        digest(canonicalPathKeySync(root)) === intent.canonicalDestinationSignature;
      if (!sameDestination()) return unknown('候选或原工程身份已变，无法核对，未重新导入。');
      const outcome = await this.projects.transact(root, async transaction => {
        const saved = transaction.existingDocument.project;
        if (!sameDestination() || saved.id !== intent.destinationProjectId) return 'unknown' as const;
        if (intent.expected && digest(saved) === intent.expected.digest) {
          const ids = new Set([intent.expected.assetId, ...intent.expected.additionalAssetIds ?? []]);
          const assets = saved.assets.filter(asset => ids.has(asset.id));
          if (assets.length !== ids.size || (await verifyPinnedEpisodeAssets(root, assets)).length || !sameDestination()) return 'unknown' as const;
          return 'committed' as const;
        }
        if (digest(saved) !== intent.baselineDigest) return 'unknown' as const;
        // Only the existing importer can prove and reconcile its owned copies.
        // Across a process restart the callback is unavailable; baseline alone
        // cannot prove zero-write or safe deletion of residue.
        const record = this.sceneImportRecovery.get(intent.operationId);
        return record?.intentDigest === digest(intent) ? record.recovery ? record.recovery.reconcile(saved) : 'not-committed' as const : 'unknown' as const;
      });
      if (outcome === 'unknown' || outcome === 'not-committed-preserved')
        return unknown('无法确认原操作结果或有归属不明的残留文件；保留原操作，未重新导入。');
      if (outcome === 'committed' && (!intent.expected || intent.kind === 'adopt-template-scene' &&
          (!intent.expected.originalTakeId || !intent.expected.adoptedTakeId))) return unknown('缺少原操作已保存版本证明。');
      await this.clearSceneImport(journal, intent, outcome === 'committed');
      if (outcome === 'not-committed') return this.sceneImportStatus(journal, intent, outcome, '确认原操作未保存；可重新明确选择导入。');
      const receipt = this.sceneImportStatus(journal, intent, 'committed', '已核对原操作保存结果，未重复导入。');
      if (intent.kind === 'adopt-template-scene') return { ...receipt, templateSceneAdoption: { episodeId: intent.episodeId,
        projectId: intent.destinationProjectId, target: intent.target, originalSavedDigest: intent.originalSavedDigest,
        savedDigest: intent.expected!.digest, originalTakeId: intent.expected!.originalTakeId!, adoptedTakeId: intent.expected!.adoptedTakeId!,
        originalWritten: true } };
      return { ...receipt, templateSceneCopy: { episodeId: intent.episodeId, originalProjectId: intent.originalProjectId,
        originalSavedDigest: intent.originalSavedDigest, targetVersionId: intent.targetVersionId, targetSignature: intent.targetSignature,
        target: intent.target, candidateProjectRoot: intent.destination, candidateProjectId: intent.destinationProjectId,
        originalWritten: false, qualification: 'isolated-editable-scene-not-rendered' } };
    } catch {
      return unknown('原操作核对失败，保留待核对结果，未重新导入。');
    }
  }

  /** Explicitly create a separate editable candidate from the original saved scene.
   * Keep the in-progress template pin; approved resources are imported only
   * for the explicit scene selection, in the formal asset/Take save. */
  private async copyTemplateScene(journal: Journal, action: Extract<SeriesBatchAction, { kind: 'copy-template-scene' | 'adopt-template-scene' }>): Promise<SeriesBatchReceipt> {
    const row = journal.episodes.find(item => item.episode.episodeId === action.episodeId);
    if (!row?.projectRoot || !row.projectId || needsSaveProof(row) || this.activeEpisodes.get(journal.batchId.toLowerCase()) === action.episodeId)
      throw new Error('分集尚未结算到可核对的保存版本。');
    const root = row.projectRoot;
    if (this.editorOwns(root)) throw new Error('请先保存并关闭原分集。');
    const base = await this.projects.openReadOnly(root);
    if (action.kind === 'adopt-template-scene' && base.upgradeSourceVersion)
      throw new Error('请先升级所选旧分集，再在新版中采用场景。');
    if (base.project.id !== row.projectId || digest(base.project) !== action.expectedSavedDigest ||
        base.project.seriesTemplate?.spec.versionId !== templatePin(journal, row).templateVersionId ||
        base.project.seriesTemplate.episode?.episodeId !== action.episodeId ||
        base.project.seriesTemplate.episode.operationId !== row.episode.operationId)
      throw new Error('原保存版本已变化，请重新预览。');
    const preview = (await this.previewTemplateUpgrade(journal, { kind: 'preview-template-upgrade',
      batchId: action.batchId, templateRoot: action.templateRoot, expectedVersionId: action.expectedVersionId,
      scope: { kind: 'selected', episodeIds: [action.episodeId] } })).templateUpgrade!;
    if (preview.targetSignature !== action.expectedTargetSignature)
      throw new Error('新版模板内容已变化，请重新预览。');
    const selection = preview.rows[0];
    const target = selection?.comparisonTargets?.find(item => item.shotId === action.shotId &&
      item.layerId === action.layerId && item.dialogueId === action.dialogueId && item.slotId === action.slotId &&
      item.oldAssetId === action.oldAssetId && item.newAssetId === action.newAssetId);
    if (!target || selection?.savedDigest !== action.expectedSavedDigest) throw new Error('该镜头素材不支持安全独立比较，请重新预览。');
    const sourceInfo = await lstat(root);
    if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) throw new Error('原分集目录不是已登记实体目录。');
    const canonicalRoot = await productionRoot(root);
    if (row.canonicalRootSignature && row.canonicalRootSignature !== digest(canonicalRoot))
      throw new Error('原分集目录已变化。');
    const file = path.join(root, PROJECT_FILE_NAME), originalBytes = readFileSync(file);
    if (digest((await this.projects.openReadOnly(root, originalBytes)).project) !== action.expectedSavedDigest) throw new Error('原保存版本已变化。');
    const project = base.project;
    if (action.kind === 'adopt-template-scene' && target.resourceKind) {
      const proof = journal.sceneComparisons?.find(p => p.candidateProjectId === action.candidateProjectId &&
        p.episodeId === action.episodeId && p.originalProjectId === project.id && p.originalSavedDigest === action.expectedSavedDigest &&
        p.targetVersionId === action.expectedVersionId && p.targetSignature === preview.targetSignature &&
        isDeepStrictEqual(p.target, target));
      if (!proof) throw new Error('请先为当前镜头和选定版本建立比较副本。');
      if (this.editorOwns(proof.candidateProjectRoot)) throw new Error('请先关闭比较副本。');
      const compared = await this.projects.openReadOnly(proof.candidateProjectRoot).catch(() => null);
      const media = compared?.project.assets.filter(a => proof.mediaIds.includes(a.id)) ?? [];
      if (!compared || compared.project.id !== proof.candidateProjectId || digest(compared.project) !== proof.candidateSavedDigest ||
          media.length !== proof.mediaIds.length || (await verifyPinnedEpisodeAssets(proof.candidateProjectRoot, media)).length)
        throw new Error('比较副本已变化，请重新试用。');
    }
    if (!target.resourceKind && (await verifyPinnedEpisodeAssets(root, project.assets)).length)
      throw new Error('原工程包含不能核对的素材，未建立比较副本。');
    if (action.kind === 'adopt-template-scene' && project.shotFinals?.some(final => final.shotId === target.shotId))
      throw new Error('镜头已定稿，只可建立独立比较副本。');
    const adoption = action.kind === 'adopt-template-scene';
    const build = (baseProject: Project, newAssetId: string, importedFaceIds?: ImportedFaceIds) => {
      const priorSet = baseProject.shotTakes?.find(set => set.shotId === target.shotId);
      const priorShot = baseProject.shots.find(shot => shot.id === target.shotId)!;
      const usedNames = new Set(priorSet?.takes.map(take => take.name));
      let name = '新版素材方案';
      for (let suffix = 2; usedNames.has(name); suffix++) name = '新版素材方案 ' + suffix;
      const working = adoption ? editShotTake(baseProject, target.shotId, { kind: 'fork', name }) : baseProject;
      const workingSet = working.shotTakes?.find(set => set.shotId === target.shotId);
      // In a newly created set the only inactive Take is the saved baseline;
      // in an existing set the prior active identity is the sole true baseline.
      const originalTakeId = adoption ? priorSet?.activeId ?? workingSet?.takes.find(take => take.id !== workingSet.activeId)?.id : undefined;
      const candidate = preserveShotTakes(working, applySceneResource(working, target, newAssetId, importedFaceIds));
      const takes = adoption ? candidate.shotTakes!.find(set => set.shotId === target.shotId)! : undefined;
      const originalTake = takes?.takes.find(take => take.id === originalTakeId);
      // Rebase all existing alternatives against the new live Shot; prove every
      // prior inactive Take still reconstructs exactly, rather than assuming
      // that a preserved ID means unchanged authored content.
      const candidateShot = candidate.shots.find(shot => shot.id === target.shotId)!;
      const candidateSet = candidate.shotTakes?.find(set => set.shotId === target.shotId);
      for (const take of priorSet?.takes ?? []) {
        if (!adoption && take.id === priorSet?.activeId) continue; // original saved project remains intact for comparison
        const retained = candidateSet?.takes.find(row => row.id === take.id);
        if (!retained || retained.name !== take.name ||
            !isDeepStrictEqual(readShotTake(candidateShot, retained.overrides), readShotTake(priorShot, take.overrides)))
          throw new Error('已有镜头方案无法完整保留。');
      }
      if (adoption) {
        if (!originalTake || !takes) throw new Error('原镜头方案无法保留。');
        const restored = editShotTake(candidate, target.shotId, { kind: 'switch', takeId: originalTake.id });
        if (digest(restored.shots.find(shot => shot.id === target.shotId)) !== digest(baseProject.shots.find(shot => shot.id === target.shotId)))
          throw new Error('原镜头方案无法完整恢复。');
      }
      return { candidate, originalTake, takes };
    };
    // Pin the actual manifest and selected target media, not merely versionId.
    const templateRoot = await productionRoot(action.templateRoot);
    const templateFile = path.join(templateRoot, PROJECT_FILE_NAME);
    const templateBytes = readFileSync(templateFile);
    const template = await this.projects.readSeriesTemplate(templateRoot, templateBytes);
    if (digest(template) !== action.expectedTargetSignature)
      throw new Error('新版模板内容已变化，请重新预览。');
    const kind = target.resourceKind === 'actor' ? 'character' : target.resourceKind === 'voice' ? 'audio' : 'image';
    const selectionResource = { kind, id: target.newAssetId } as const;
    const { assets: approved, closure } = sceneMedia(template, selectionResource);
    if (!approved.length || closure.issues.length) throw new Error('新版素材已变化，请重新预览。');
    const mediaIdentity = (media: string) => {
      const entry = lstatSync(media, { bigint: true });
      if (!entry.isFile()) throw new Error('新版素材已变化，请重新预览。');
      return [entry.dev, entry.ino, entry.size, entry.ctimeNs, entry.mtimeNs].map(String).join(':');
    };
    const sourceFiles = await Promise.all(approved.map(async asset => {
      const media = await resolveProjectAssetPath(templateRoot, asset.relativePath);
      if (!asset.sha256 || !media) throw new Error('新版素材已变化，请重新预览。');
      return { asset, media, identity: mediaIdentity(media), version: selectedSourceVersion(lstatSync(media, { bigint: true })) };
    }));
    const assertTarget = () => {
      if (canonicalPathKeySync(action.templateRoot) !== portablePathKey(templateRoot) ||
          !readFileSync(templateFile).equals(templateBytes) ||
          sourceFiles.some(({ asset, media, identity }) =>
            canonicalPathKeySync(path.join(templateRoot, asset.relativePath)) !== portablePathKey(media) ||
            mediaIdentity(media) !== identity))
        throw new Error('新版模板或素材在复制期间变化，请重新预览。');
    };
    const localTarget = project.assets.find(asset => asset.id === target.newAssetId);
    const targetAsset = approved.find(a => a.id === target.newAssetId);
    const enrolled = kind === 'image' && localTarget?.kind === 'image' && targetAsset?.kind === 'image' &&
      localTarget.sha256 === targetAsset.sha256 && localTarget.width === targetAsset.width &&
      localTarget.height === targetAsset.height && localTarget.mimeType === targetAsset.mimeType;
    const old = sceneMedia(project, { kind, id: target.oldAssetId });
    if (old.closure.issues.length || !old.assets.length) throw new Error('原工程选定素材不可用。');
    const localAssets = [...old.assets, ...(enrolled ? [localTarget] : [])];
    const localMedia = await Promise.all(localAssets.map(async asset => {
      const file = await resolveProjectAssetPath(root, asset.relativePath);
      if (!file) throw new Error('原工程选定素材不可用。');
      return { asset, file, identity: mediaIdentity(file) };
    }));
    if ((await verifyPinnedEpisodeAssets(root, localAssets)).length ||
        (await verifyPinnedEpisodeAssets(templateRoot, approved)).length)
      throw new Error('选定素材无法核对。');
    const local = this.projects.seriesWriter(this.coordinator);
    const assertSource = () => {
      if (this.editorOwns(root) || canonicalPathKeySync(root) !== portablePathKey(canonicalRoot) || !readFileSync(file).equals(originalBytes))
        throw new Error('原分集在复制期间变化，未确认候选。');
      assertTarget();
      for (const { asset, file: media, identity } of localMedia) {
        if (canonicalPathKeySync(path.join(root, asset.relativePath)) !== portablePathKey(media) || mediaIdentity(media) !== identity)
          throw new Error('原工程素材已变化，请重新预览。');
      }
    };
    const importSceneMedia = async (destination: string, snapshot: Project) => {
      const origins = kind === 'audio' ? undefined : approved.map(asset => {
        if (asset.kind !== 'image' || readImageSourceEvidence(template, asset.id, 'project-use').status === 'restricted')
          throw new Error('所选素材没有当前版本的使用许可。');
        const origin = imageSourceIdentity(template.id, asset);
        if (!origin) throw new Error('所选素材缺少可核对的来源版本。');
        return origin;
      });
      const savedFile = path.join(destination, PROJECT_FILE_NAME), bytes = readFileSync(savedFile);
      const check = () => {
        assertSource();
        if (this.editorOwns(destination) || !readFileSync(savedFile).equals(bytes))
          throw new Error('目标工程在素材导入期间变化。');
      };
      const importer = new AssetImportService({ projectService: local, audioProbe: this.audioProbe,
        getCurrentProjectSnapshot: candidateRoot => {
          if (candidateRoot !== destination) return null;
          check();
          return { project: snapshot, revision: 0, openInstanceId: 1 };
        } });
      let built: ReturnType<typeof build> | undefined;
      const intent: SceneImportIntent = {
        operationId: randomUUID(), episodeId: action.episodeId, kind: action.kind, actionDigest: digest(action),
        destination, destinationProjectId: snapshot.id, canonicalDestinationSignature: digest(canonicalPathKeySync(destination)),
        originalProjectId: project.id, originalSavedDigest: action.expectedSavedDigest, targetVersionId: action.expectedVersionId,
        targetSignature: preview.targetSignature, target, baselineDigest: digest(snapshot), templateRoot,
      };
      journal.sceneImports = [...journal.sceneImports ?? [], intent];
      await this.write(journal);
      let result: Awaited<ReturnType<AssetImportService['importCandidates']>>;
      try {
        result = await importer.importCandidates({ projectRoot: destination, project: snapshot, baseRevision: 0,
          candidates: sourceFiles.map(({ media, asset, version }) =>
            ({ sourcePath: media, declaredMimeType: asset.mimeType, expectedSourceVersion: version })) }, {
          operationId: intent.operationId, openInstanceId: 1, imageHashes: new Set(approved.map(a => a.sha256!)),
          freshImageIds: true, imageSourceOrigins: origins,
          hasCommitted: saved => !!intent.expected && digest(saved) === intent.expected.digest,
          settleRecoveredSave: saved => !!intent.expected && digest(saved) === intent.expected.digest,
          apply: async (withAssets, imports) => {
            check();
            const transfers = approved.map((sourceAsset, i) => {
              const imported = imports[i]?.asset;
              if (imports[i]?.status !== 'imported' || !imported || sourceAsset.sha256 !== imported.sha256 ||
                  sourceAsset.kind !== imported.kind || sourceAsset.mimeType !== imported.mimeType ||
                  (sourceAsset.kind === 'image' && imported.kind === 'image' &&
                    (sourceAsset.width !== imported.width || sourceAsset.height !== imported.height)) ||
                  (sourceAsset.kind === 'audio' && imported.kind === 'audio' && sourceAsset.durationMs !== imported.durationMs))
                throw new Error('新版素材实际内容与批准版本不符。');
              return { sourceAsset, targetId: imported.id, reused: true, targetRelativePath: imported.relativePath, sha256: imported.sha256 };
            });
            // The native importer has staged the media. The formal resource planner
            // remaps the character, expressions and profiles onto those exact new IDs.
            if (kind === 'character') {
              const candidate = buildImportedProjectCandidate({
                sourceProject: template, targetProject: withAssets, closure, plannedAssets: transfers,
                createId: randomUUID, updatedAtIso: withAssets.updatedAt, selections: [selectionResource],
              });
              const actor = candidate.importedCharacters.find(c => c.importProvenance?.sourceDefinitionId === target.newAssetId);
              if (!actor) throw new Error('无法核对新版角色定义。');
              built = build(candidate.project, actor.id, {
                expressions: candidate.characterExpressionIdMaps.get(target.newAssetId),
                poses: candidate.characterMouthPoseIdMaps.get(target.newAssetId),
              });
            } else {
              built = build(withAssets, transfers[0]!.targetId);
            }
            intent.expected = { digest: digest(built.candidate), assetId: transfers[0]!.targetId,
              additionalAssetIds: transfers.slice(1).map(t => t.targetId),
              originalTakeId: built.originalTake?.id, adoptedTakeId: built.takes?.activeId };
            // Save the exact expected manifest before the importer may publish it.
            await this.write(journal);
            return built.candidate;
          },
        });
      } catch (cause) {
        if (cause instanceof AssetImportSaveUncertain) {
          this.sceneImportRecovery.set(intent.operationId, { intentDigest: digest(SceneImportIntent.parse(intent)), recovery: cause });
          return null;
        }
        // Native non-uncertain failures have settled rollback or never begun.
        // Retain that proof until the existing journal acknowledges clearing.
        this.sceneImportRecovery.set(intent.operationId, { intentDigest: digest(SceneImportIntent.parse(intent)) });
        try { await this.clearSceneImport(journal, intent); } catch { return null; }
        throw cause;
      }
      // A successful native save is authoritative. The durable marker survives
      // any failure to write the clearing receipt; do not start a second copy.
      if (!result.projectChanged) this.sceneImportRecovery.set(intent.operationId, { intentDigest: digest(SceneImportIntent.parse(intent)) });
      try { await this.clearSceneImport(journal, intent, result.projectChanged && !!built); } catch { return null; }
      if (!result.projectChanged || !built) throw new Error('新版素材未完成导入及保存。');
      return { ...built, project: result.project };
    };
    if (adoption) {
      if (!enrolled) {
        const built = await importSceneMedia(root, project);
        if (!built) return this.sceneImportStatus(journal, journal.sceneImports!.find(item => item.episodeId === action.episodeId)!,
          'unknown', '原素材导入结果待核对，未重复执行。');
        return { ...publicReceipt(journal), templateSceneAdoption: { episodeId: action.episodeId,
          projectId: built.project.id, target, originalSavedDigest: action.expectedSavedDigest,
          savedDigest: digest(built.project), originalTakeId: built.originalTake!.id, adoptedTakeId: built.takes!.activeId, originalWritten: true } };
      }
      const { candidate, originalTake, takes } = build(project, target.newAssetId);
      const guard = assertSource;
      const document = await this.projects.transact(root, async transaction => {
        if (digest(transaction.existingDocument.project) !== action.expectedSavedDigest)
          throw new Error('原保存版本已变化，请重新预览。');
        guard();
        return transaction.save(candidate, undefined, guard);
      });
      return { ...publicReceipt(journal), templateSceneAdoption: { episodeId: action.episodeId,
        projectId: document.project.id, target, originalSavedDigest: action.expectedSavedDigest,
        savedDigest: digest(document.project), originalTakeId: originalTake!.id, adoptedTakeId: takes!.activeId, originalWritten: true } };
    }
    // Like episode creation, tolerate absent unused catalog entries only. The filesystem
    // still rejects non-files, unsafe paths, permission failures and missing shot media.
    let requiredPaths: Set<string> | undefined;
    const allowUnusedMissing = (relativePath: string) => {
      requiredPaths ??= new Set(episodeDependencyAssets(project, [...presentationSelections(project),
        ...(project.editorialSequences ?? []).flatMap(sequence => (sequence.audioMix?.clips ?? [])
          .map(clip => ({ kind: 'audio' as const, id: clip.assetId }))),
        ...project.shots.map(shot => ({ kind: 'whole-shot' as const, id: shot.id }))]).map(a => a.relativePath));
      return !requiredPaths.has(relativePath);
    };
    const document = await local.saveAsCopy({ projectRoot: root, parentDirectory: journal.parentDirectory,
      projectName: action.candidateName, project: enrolled ? build(project, target.newAssetId).candidate : project, revision: 0, openInstanceId: 1 }, assertSource,
      async (destination, snapshot) => {
        if ((await verifyPinnedEpisodeAssets(destination, target.resourceKind ? localAssets : snapshot.assets)).length)
          throw new Error('候选素材无法核对。');
        if ((await verifyPinnedEpisodeAssets(templateRoot, approved)).length)
          throw new Error('新版素材无法核对。');
        assertTarget();
      }, target.resourceKind ? allowUnusedMissing : undefined);
    if (!enrolled) {
      try {
        if (!await importSceneMedia(document.projectRoot, document.project))
          return this.sceneImportStatus(journal, journal.sceneImports!.find(item => item.episodeId === action.episodeId)!,
            'unknown', '独立副本素材导入结果待核对，原分集未修改。');
      } catch (cause) {
        // Do not delete an isolated copy after an uncertain save or an
        // intervening editor. It is not a confirmed comparison candidate.
        throw new Error('独立副本已建立，但新版素材导入未确认；原分集未修改。请核对副本：' + document.projectRoot, { cause });
      }
    }
    return { ...publicReceipt(journal), templateSceneCopy: { episodeId: action.episodeId, originalProjectId: project.id,
      originalSavedDigest: action.expectedSavedDigest, targetVersionId: action.expectedVersionId, targetSignature: preview.targetSignature, target,
      candidateProjectRoot: document.projectRoot, candidateProjectId: document.project.id, originalWritten: false,
      qualification: 'isolated-editable-scene-not-rendered' } };
  }

  private async applyTemplateUpgrade(journal: Journal, action: Extract<SeriesBatchAction, { kind: 'apply-template-upgrade' }>): Promise<SeriesBatchReceipt> {
    const preview = (await this.previewTemplateUpgrade(journal, action)).templateUpgrade!;
    if (preview.token !== action.token) throw new Error('升级范围、输入或版本已变化，请重新预览。');
    const selected = preview.rows.filter(row => row.disposition === 'eligible');
    if (!selected.length) throw new Error('没有可升级的未开始分集；请调整范围。');
    const target = await this.projects.readSeriesTemplate(action.templateRoot);
    if (digest(target) !== preview.targetSignature) throw new Error('模板在确认期间变化。');
    const pin = { templateRoot: path.resolve(action.templateRoot), templateVersionId: action.expectedVersionId, templateSignature: preview.targetSignature, templateVersion: target.seriesTemplate!.spec.version };
    const next = structuredClone(journal);
    for (const item of selected) {
      const row = next.episodes.find(row => row.episode.episodeId === item.episodeId)!;
      row.templatePin = pin;
      row.episode = { ...row.episode, templateVersionId: pin.templateVersionId };
      row.state = 'pending';
      row.notices = undefined;
      row.retryMissingPinnedAsset = undefined;
      row.pinnedMediaUnverified = undefined;
      if (next.planning) {
        const index = next.planning.episodes.findIndex(plan => plan.episodeId === item.episodeId);
        if (index >= 0) next.planning.episodes[index] = inspectPlannedEpisode(target, row).episode;
      }
    }
    // A single original-template common-resource list is not evidence of
    // unchanged resources across a mixed-version batch.
    if (next.planning) next.planning.commonSlots = [];
    await this.write(next);
    Object.assign(journal, next);
    return publicReceipt(journal);
  }

  /** Retain the original production owner. Upgrade is an explicit, separate decision per episode. */
  private async upgradeProjects(journal: Journal, episodeIds: string[]): Promise<SeriesBatchReceipt> {
    const selected = new Set(episodeIds);
    const rows = journal.episodes.filter(row => selected.has(row.episode.episodeId));
    if (!selected.size || rows.length !== selected.size || new Set(rows.map(row => row.episode.episodeId)).size !== rows.length)
      throw new Error('只可选择当前批次的分集。');
    for (const row of rows) {
      const root = row.projectRoot;
      const prior = row.projectUpgrade;
      try {
        if (!root || !row.projectId || !row.savedManifest || !row.canonicalRootSignature ||
            !['completed', 'partial'].includes(row.state) || journal.sceneImports?.some(intent => intent.episodeId === row.episode.episodeId))
          throw new Error('请先核对本集正式保存结果。');
        const canonical = await productionRoot(root);
        const check = () => {
          if (canonicalPathKeySync(root) !== canonical || digest(canonical) !== row.canonicalRootSignature)
            throw new Error('分集原稿位置已变化，请核对。');
          if (this.editorOwns(root) || this.editorOwns(canonical)) throw new Error('请先保存并关闭此分集。');
        };
        check();
        const source = await this.projects.openReadOnly(root, undefined, true);
        const template = source.project.seriesTemplate;
        if (source.project.id !== row.projectId || template?.kind !== 'episode' ||
            template.episode?.episodeId !== row.episode.episodeId || template.episode.operationId !== row.episode.operationId ||
            template.spec.versionId !== templatePin(journal, row).templateVersionId ||
            row.savedManifest !== digest(source.project) || !source.upgradeSourceVersion ||
            prior?.sourceVersion && source.upgradeSourceVersion !== prior.sourceVersion)
          throw new Error('原稿版本或身份已变化，或已是新格式，请重新核对。');
        // A killed writer may leave a reserved directory but no published manifest.
        // Never reclaim unknown files. Use a deterministic sibling; after success
        // keep using its exact receipt even if the interrupted directory disappears.
        const actualSource = await realpath(root);
        check();
        const base = path.basename(actualSource, path.extname(actualSource)) + '-新版';
        let projectName = base;
        for (let attempt = 1; ; attempt++) {
          const candidate = path.join(path.dirname(actualSource), projectName + PROJECT_ROOT_EXTENSION);
          if (prior?.destination) {
            if (portablePathKey(candidate) === portablePathKey(prior.destination)) break;
          } else {
            const probe = (file: string) => lstat(file).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error;
            });
            const directory = await probe(candidate);
            if (!directory?.isDirectory() || directory.isSymbolicLink() ||
                await probe(path.join(candidate, 'project.json'))) break;
          }
          if (attempt >= 32) throw new Error('请核对已占用的分集升级目录。');
          projectName = base + '-' + (attempt + 1);
        }
        const result = await this.projects.upgradeProject({ projectRoot: root, project: source.project, projectName,
          upgradeSourceVersion: source.upgradeSourceVersion }, check);
        check();
        row.projectUpgrade = { state: result.reused ? 'reused' : 'published', destination: result.document.projectRoot,
          sourceVersion: source.upgradeSourceVersion };
      } catch (error) {
        row.projectUpgrade = { state: 'blocked', message: message(error),
          destination: prior?.destination, sourceVersion: prior?.sourceVersion };
      }
      // Persist each result independently. Lost acknowledgements reconcile through the exact upgrade witness.
      await this.write(journal);
    }
    return publicReceipt(journal);
  }

  /** Sender-side authorization remains exactly the local H08 owner check. */
  private async withOriginalEpisode<T>(journal: Journal,
    action: Extract<SeriesBatchAction, { kind: 'takeover' | 'prepare-portable-episode-check' }>,
    read: (project: Project, row: Receipt, root: string) => Promise<T>): Promise<T> {
    const row = journal.episodes.find(item => item.episode.episodeId === action.episodeId);
    const root = row?.projectRoot;
    const denied = () => new Error('无法核对这个分集的原保存位置和工程身份；请恢复原位置后再读取交接。');
    const pathKey = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    if (!root || row.projectId !== action.projectId || !path.isAbsolute(action.projectRoot) ||
        pathKey(root) !== pathKey(action.projectRoot)) throw denied();
    const canonicalRoot = await productionRoot(root).catch(() => null);
    const rootInfo = await lstat(root).catch(() => null);
    if (!canonicalRoot || !rootInfo?.isDirectory() || rootInfo.isSymbolicLink() ||
        row.canonicalRootSignature && row.canonicalRootSignature !== digest(canonicalRoot)) throw denied();
    const projectFile = path.join(root, PROJECT_FILE_NAME);
    const savedIdentity = await productionOutputIdentity(projectFile);
    const result = await this.projects.withSavedSnapshot(root, async ({ project }) => {
      const template = project.seriesTemplate;
      if (project.id !== row.projectId || template?.kind !== 'episode' || template.spec.versionId !== templatePin(journal, row).templateVersionId ||
          template.episode?.episodeId !== action.episodeId || template.episode?.operationId !== row.episode.operationId)
        throw denied();
      return read(project, row, root);
    });
    // Do not splice a newer batch/operation or retargeted project into an older read.
    const latest = await this.require(journal.batchId);
    if (await productionRoot(root).catch(() => null) !== canonicalRoot || digest(latest) !== digest(journal) ||
        digest(await productionOutputIdentity(projectFile)) !== digest(savedIdentity))
      throw new Error('交接记录在读取期间改变，请重新读取。');
    return result;
  }

  private async preparePortableEpisode(journal: Journal,
    action: Extract<SeriesBatchAction, { kind: 'prepare-portable-episode-check' }>): Promise<SeriesBatchReceipt> {
    if (action.shareMetadata !== true || action.assetIds.length > 32 || new Set(action.assetIds).size !== action.assetIds.length)
      throw new Error('只允许明确选择要共享的有限元数据。');
    const portablePacket = await this.withOriginalEpisode(journal, action, async (project, row, root) => {
      const template = project.seriesTemplate!;
      const assets = [];
      for (const assetId of action.assetIds) {
        const asset = project.assets.find(item => item.id === assetId);
        if (!asset) throw new Error('所选素材不属于原分集保存版。');
        const evidence = await inspectPortableAsset(root, asset);
        assets.push({ assetId, ...(evidence.status === 'verified' ? { sha256: evidence.sha256 } : {}) });
      }
      return PortableEpisodeCheckPacketSchema.parse({ version: 1, packetId: randomUUID(), projectId: project.id,
        episodeId: action.episodeId, seriesId: template.spec.seriesId, templateId: template.spec.templateId,
        templateVersionId: template.spec.versionId, savedManifest: digest(project), assets,
        ...(action.shareOperation && { operation: { operationId: row.attempt.operationId, state: row.state, authority: 'recorded-only' } }),
        ...(action.shotIds && { shots: action.shotIds.map(shotId => {
          const shot = project.shots.find(item => item.id === shotId);
          if (!shot) throw new Error('所选镜头不属于原分集保存版。');
          const closure = projectShotAssetClosure(project, shotId)!;
          return { shotId, digest: digest(shot), assetIds: action.assetIds.filter(id => closure.assetIds.has(id)),
            dependencyIssueCount: closure.issueCount,
            dependencyScope: 'selected-assets-only' };
        }) }),
      });
    });
    return { batchId: journal.batchId, templateVersionId: journal.templateVersionId, episodes: [], portablePacket };
  }

  private async inspectPortableEpisode(action: Extract<SeriesBatchAction, { kind: 'inspect-portable-episode-check' }>): Promise<SeriesBatchReceipt> {
    const packet = PortableEpisodeCheckPacketSchema.parse(action.packet);
    const denied = () => new Error('请明确选择接收设备上同一原生分集的安全本机目录。');
    const pin = async (selectedRoot: string) => {
      if (!path.isAbsolute(selectedRoot)) throw denied();
      const root = await productionRoot(selectedRoot).catch(() => null);
      const info = await lstat(selectedRoot).catch(() => null);
      if (!root || portablePathKey(root) !== portablePathKey(selectedRoot) || !info?.isDirectory() || info.isSymbolicLink()) throw denied();
      const file = path.join(root, PROJECT_FILE_NAME);
      return { root, file, identity: await productionOutputIdentity(file) };
    };
    const local = await pin(action.projectRoot);
    const incoming = action.incomingProjectRoot && await pin(action.incomingProjectRoot);
    if (incoming && (!packet.shots || portablePathKey(incoming.root) === portablePathKey(local.root))) throw denied();
    const validate = (project: Project) => {
      const template = project.seriesTemplate;
      if (project.id !== packet.projectId || template?.kind !== 'episode' || template.episode?.episodeId !== packet.episodeId ||
          template.spec.seriesId !== packet.seriesId || template.spec.templateId !== packet.templateId ||
          template.spec.versionId !== packet.templateVersionId) throw denied();
    };
    type AssetStatus = NonNullable<SeriesBatchReceipt['portableCheck']>['assets'][number]['status'];
    const inspectAssets = async (project: Project, root: string) => {
      const assets = [];
      for (const selected of packet.assets) {
        const asset = project.assets.find(item => item.id === selected.assetId);
        if (!asset) { assets.push({ assetId: selected.assetId, status: 'missing' as const }); continue; }
        const evidence = await inspectPortableAsset(root, asset);
        const status: AssetStatus =
          evidence.status === 'missing' ? 'missing' : !selected.sha256 || evidence.status === 'not-verified' ? 'not-verified'
            : evidence.status === 'verified' && evidence.sha256 === selected.sha256 ? 'verified-bytes' : 'different';
        assets.push({ assetId: selected.assetId, status });
      }
      return assets;
    };
    const incomingEvidence = incoming ? await this.projects.withSavedSnapshot(incoming.root, async ({ project }) => {
      validate(project);
      return {
        shots: new Map(project.shots.filter(shot => packet.shots?.some(row => row.shotId === shot.id)).map(shot =>
          [shot.id, { digest: digest(shot), closure: projectShotAssetClosure(project, shot.id) }])),
        assets: await inspectAssets(project, incoming.root),
      };
    }) : undefined;
    const portableCheck = await this.projects.withSavedSnapshot(local.root, async ({ project }) => {
      validate(project);
      const assets = (await inspectAssets(project, local.root)).map(asset => ({
        ...asset, ...(incomingEvidence && { incomingStatus: incomingEvidence.assets.find(row => row.assetId === asset.assetId)!.status }),
      }));
      return { authority: 'metadata-comparison-only' as const, wroteProject: false as const,
        saved: digest(project) === packet.savedManifest ? 'same-saved-manifest' as const : 'local-saved-version-differs' as const, assets,
        ...(packet.shots && { shots: packet.shots.map(baseline => {
          const shot = project.shots.find(item => item.id === baseline.shotId);
          const saved = shot && digest(shot);
          const classify = (value?: string) => !value ? 'missing' as const : value === baseline.digest ? 'unchanged' as const : 'changed' as const;
          const localClosure = projectShotAssetClosure(project, baseline.shotId);
          const affectedAssetIds = assets.filter(asset => asset.status !== 'verified-bytes' &&
            (baseline.assetIds.includes(asset.assetId) || localClosure?.assetIds.has(asset.assetId))).map(asset => asset.assetId);
          const incomingShot = incomingEvidence?.shots.get(baseline.shotId);
          const other = incomingShot?.digest;
          const incomingAffectedAssetIds = incomingEvidence?.assets.filter(asset => asset.status !== 'verified-bytes' &&
            (baseline.assetIds.includes(asset.assetId) || incomingShot?.closure?.assetIds.has(asset.assetId))).map(asset => asset.assetId);
          return { shotId: baseline.shotId, local: classify(saved), affectedAssetIds,
            dependencyScope: 'selected-assets-only' as const, baselineDependencyIssueCount: baseline.dependencyIssueCount,
            localDependencyIssueCount: localClosure?.issueCount,
            ...(incomingEvidence && { incoming: classify(other), incomingAffectedAssetIds, incomingDependencyIssueCount: incomingShot?.closure?.issueCount, comparisonScope: 'shot-structure-only' as const, comparison: saved === other ? 'same' as const
              : saved === baseline.digest ? 'incoming-only' as const : other === baseline.digest ? 'local-only' as const : 'divergent' as const }),
          };
        }) }),
      };
    });
    for (const pinned of incoming ? [local, incoming] : [local])
      if (await productionRoot(pinned.root).catch(() => null) !== pinned.root ||
          digest(await productionOutputIdentity(pinned.file)) !== digest(pinned.identity))
        throw new Error('接收目录在核对期间变化，请重新选择。');
    return { batchId: packet.packetId, templateVersionId: packet.templateVersionId, episodes: [], portableCheck };
  }

  private async inspectTakeover(journal: Journal, action: Extract<SeriesBatchAction, { kind: 'takeover' }>): Promise<SeriesBatchReceipt> {
    const takeover = await this.withOriginalEpisode(journal, action, async (project, row, root): Promise<SeriesEpisodeTakeover> => {
      const template = project.seriesTemplate!;
      const proofPending = needsSaveProof(row);
      const source = !proofPending && project.genesisScriptSources?.find(item => item.id === row.sourceId);
      const ownedShots = new Set(source ? source.shots.map(shot => shot.shotId) : []);
      const shotIds = project.shots.filter(shot => ownedShots.has(shot.id)).map(shot => shot.id);
      const savedState = !row.projectUpdatedAt ? 'no-receipt'
        : row.projectUpdatedAt !== project.updatedAt || row.savedManifest && row.savedManifest !== digest(project) ? 'changed-since-receipt'
        : row.savedManifest && row.canonicalRootSignature ? 'matches-receipt' : 'legacy-unverified';
      const next = proofPending ? 'verify-original-first' : row.state === 'running' ? 'await-running'
        : savedState === 'changed-since-receipt' || row.sourceId && !source ? 'review-saved-edits'
        : row.state === 'completed' && savedState === 'matches-receipt' && source && shotIds.length ? 'skip-completed'
        : row.state === 'completed' ? 'verify-original-first'
        : row.state === 'partial' || row.state === 'failed' ? 'review-local-gaps' : 'review-pending';
      const brief = journal.planning?.brief;
      const quota = journal.quota && displaySeriesQuota(journal.quota);
      const localQuota = quota?.episodes.find(item => item.episodeId === action.episodeId);
      const drafts = this.recoveryProfile ? await createRehearsalDraftStore(this.recoveryProfile)
        .list(project.id, root, 0, 20).catch(() => undefined) : undefined;
      const director = this.recoveryProfile ? createDirectorReviewStore(this.recoveryProfile) : undefined;
      const directorChoices: SeriesEpisodeTakeover['directorChoices'] = director ? await (async () => {
        const page = await director.list(project.id, root, undefined, 20);
        let unreadableCount = page.reviews.filter(row => row.status === 'unavailable').length;
        const choices = await Promise.all(page.reviews.flatMap(row => row.status === 'recorded' && row.confirmedRehearsal
          ? [(async () => {
            const record = await director.get(project.id, root, row.reviewId).catch(() => undefined);
            if (!record?.confirmedRehearsal || !record.capture ||
                !isDeepStrictEqual(record.confirmedRehearsal, row.confirmedRehearsal)) { unreadableCount++; return undefined; }
            // A terminal deletion can legitimately read undefined, but a
            // missing owner (Shot, layer or track) is not the recorded deletion.
            // Keep the stricter saved-target rule local to this handoff view.
            const addressed = record.shotIds.every(id => project.shots.some(shot => shot.id === id)) &&
              record.changes.every(change => readRehearsalValue(project, change.path).found);
            const matched = addressed && await verifyProductionRecoveryProof({ kind: 'director', reviewId: record.id, ...record.capture },
              project, async () => record);
            return { reviewId: record.id, title: record.title, shotIds: record.shotIds,
              selection: record.confirmedRehearsal, changedProperties: record.changes.length,
              savedTargets: matched ? 'match' as const : 'not-verified' as const,
              deferredCount: record.deferredRehearsalBeats?.length ?? 0,
              ...(record.deferredRehearsalBeats && { deferredBeats: record.deferredRehearsalBeats }) };
          })()] : []));
        return { scope: 'original-confirmations-only' as const, status: 'page' as const,
          entries: choices.filter(row => row !== undefined), nextReviewId: page.nextReviewId, unreadableCount };
      })().catch(() => ({ scope: 'original-confirmations-only' as const, status: 'unavailable' as const,
        entries: [], nextReviewId: null, unreadableCount: 0 })) : undefined;
      // We cannot prove a candidate against newer unsaved editor revisions here.
      // Returning a durable draft never implies formal adoption or permission to apply it.
      return { authority: 'local-desktop', episodeId: action.episodeId, projectId: project.id,
        originalOperationId: row.episode.operationId, originalInput: row.input,
        ...(row.attempt.operationId !== row.episode.operationId ? { latestRequest: {
          operationId: row.attempt.operationId, input: row.attempt.input, expectedProjectUpdatedAt: row.attempt.expectedProjectUpdatedAt,
        } } : {}),
        priorOperationIds: row.pastOperations.map(item => item.id), state: row.state, next,
        ...(brief ? { brief: { source: brief.source, goal: brief.goal, mustKeep: brief.mustKeep, freedom: brief.freedom,
          deadline: brief.deadline, deliverables: brief.deliverables, ...(brief.assistantMode && { assistantMode: brief.assistantMode }) } } : {}),
        plan: journal.planning?.episodes.find(item => item.episodeId === action.episodeId), bindings: template.resolved,
        saved: { updatedAt: project.updatedAt, previousReceiptAt: row.projectUpdatedAt, state: savedState,
          sourceId: source ? source.id : undefined, shotIds },
        historicalGaps: row.gaps ?? [],
        ...(drafts ? { candidates: { scope: 'retained-preview-only', adoption: 'unverified', entries: drafts.summaries.map(({ id, label, source, shotIds }) => ({ id, label, source, shotIds })),
          total: drafts.total, unreadableCount: drafts.unreadableCount } } : {}),
        ...(directorChoices && { directorChoices }),
        ...(quota && localQuota ? { quota: { authority: quota.authority, external: quota.external, totals: localQuota.totals,
          operations: quota.operations.filter(item => item.episodeId === action.episodeId) } } : {}),
      };
    });
    return { batchId: journal.batchId, templateVersionId: journal.templateVersionId, episodes: [], takeover };
  }

  async settled(batchId: string): Promise<void> { await this.workers.get(batchId.toLowerCase()); }

  private async require(batchId: string) {
    const result = await this.read(batchId);
    if (!result) throw new Error('找不到系列批次。');
    return result;
  }

  private async pauseBatch(journal: Journal): Promise<SeriesBatchReceipt> {
    if (!journal.paused && journal.episodes.some(row =>
      row.state === 'pending' || row.state === 'running' || row.state === 'uncertain')) {
      await this.write({ ...journal, paused: true });
      journal.paused = true;
    }
    return publicReceipt(journal);
  }

  private async setUrgentEpisode(journal: Journal, episodeId: string | null): Promise<SeriesBatchReceipt> {
    if (episodeId !== null && !journal.episodes.some(row => row.episode.episodeId === episodeId))
      throw new Error('临时优先分集不属于此批次。');
    const urgentEpisodeId = episodeId ?? undefined;
    if (journal.urgentEpisodeId !== urgentEpisodeId) {
      await this.write({ ...journal, urgentEpisodeId });
      journal.urgentEpisodeId = urgentEpisodeId;
    }
    return publicReceipt(journal);
  }

  private admitBatch(batchId: string, admit: () => Promise<{ receipt: SeriesBatchReceipt; admitted: boolean }>) {
    const key = batchId.toLowerCase();
    return new Promise<SeriesBatchReceipt>((resolve, reject) => {
      const job = this.lockBatch(batchId, async () => {
        const { receipt, admitted } = await admit();
        if (!admitted) { resolve(receipt); return; }
        this.workers.set(key, job);
        const changes: PriorityChange[] = [];
        this.priorityChanges.set(key, changes);
        resolve(receipt);
        try {
          // Journal admission and its worker use the same ownership interval.
          // Priority changes settle durably between episodes, never mid-save.
          const journal = await this.require(batchId);
          const attempted = new Set<string>();
          for (;;) {
            while (changes.length) {
              const change = changes.shift()!;
              try { change.resolve(await change.execute(journal)); }
              catch (cause) { change.reject(cause); }
            }
            if (journal.paused) break;
            const row = episodeOrder(journal).find(item => !attempted.has(item.episode.episodeId) &&
              (item.state === 'pending' || item.state === 'running' || item.state === 'uncertain'));
            if (!row) break;
            attempted.add(row.episode.episodeId);
            this.activeEpisodes.set(key, row.episode.episodeId);
            try { await this.perform(journal, row); }
            finally { this.activeEpisodes.delete(key); }
          }
        } finally {
          this.priorityChanges.delete(key);
          for (const change of changes) change.reject(new Error('批次未能结算控制请求，请查询后重试。'));
        }
      });
      void job.finally(() => {
        if (this.workers.get(key) === job) this.workers.delete(key);
      }).catch(reject);
    });
  }

  private bindPlannedShots(journal: Journal, row: Receipt, source: NonNullable<Project['genesisScriptSources']>[number]) {
    const plan = journal.planning?.episodes.find(item => item.episodeId === row.episode.episodeId);
    if (!plan || row.attempt.operationId !== row.episode.operationId) return;
    // A trusted Genesis source from this exact attempt can establish the mapping once.
    // Duplicate original labels are not a stable block mapping, so leave them unbound.
    for (const shot of plan.shots) {
      if (shot.shotId || plan.shots.filter(item => item.label === shot.label).length !== 1) continue;
      const matches = source.shots.filter(item => item.scriptName === shot.label);
      if (matches.length === 1) shot.shotId = matches[0]!.shotId;
    }
  }

  private async seedEditorialCut(root: string, project: Project, authoredShotIds: readonly string[]): Promise<Project> {
    const authored = new Set(authoredShotIds);
    const shots = project.shots.filter(shot => authored.has(shot.id));
    if (!shots.length || project.editorialSequences?.length && project.editorialSequences.every(row => row.occurrences.length)) return project;
    const cuts = project.editorialSequences?.length ? project.editorialSequences : [{
      id: defaultSeriesCutId(project.id), name: '本集正片', occurrences: [],
    }];
    const actual = await this.projects.transact(root, async transaction => {
      if (this.editorOwns(root) || digest(transaction.existingDocument.project) !== digest(project))
        throw new Error('分集在建立作品序列时被编辑，已保留正式镜头以供人工续作。');
      const prepared = ProjectSchema.parse({ ...project, updatedAt: new Date().toISOString(), editorialSequences: cuts.map(cut =>
        cut.occurrences.length ? cut : { ...cut, occurrences: shots.map(shot => ({
          id: occurrenceId(cut.id, [], shot.id), shotId: shot.id, sourceInMs: 0, sourceOutMs: shot.durationMs,
        })) }) });
      return transaction.save(prepared, undefined, () => { if (this.editorOwns(root)) throw new Error('分集已在编辑器打开。'); });
    });
    return actual.project;
  }

  private async perform(journal: Journal, row: Receipt): Promise<void> {
    const priorPickups = row.voicePickups;
    const missingCatalog = new Set<string>();
    const checkedCatalogIds = new Set<string>();
    const unverifiedCatalog = new Set<string>();
    const verifyCatalog = async (root: string, assets: readonly Asset[]) => {
      const unchecked = assets.filter(asset => !checkedCatalogIds.has(asset.id));
      for (const assetPath of await verifyPinnedEpisodeAssets(root, unchecked)) unverifiedCatalog.add(assetPath);
      for (const asset of unchecked) checkedCatalogIds.add(asset.id);
      row.pinnedMediaUnverified = unverifiedCatalog.size ? { count: unverifiedCatalog.size,
        paths: [...unverifiedCatalog].slice(0, 16).map(item => item.slice(0, 500)) } : undefined;
    };
    // Once recognized, a precreation missing/incorrect input stays eligible
    // even when a subsequent explicit retry finds the template unavailable.
    let needsProof = needsSaveProof(row), retryPinnedInput = row.retryMissingPinnedAsset === true;
    try {
      const root = row.projectRoot ?? path.join(journal.parentDirectory, row.name.trim() + PROJECT_ROOT_EXTENSION);
      if (needsProof && (!row.projectRoot || !row.projectId))
        throw new Error('缺少待核对分集的原工程身份，没有重新创建或写入。');
      if (this.editorOwns(root)) throw new Error('该分集工程在编辑器打开，不能从后台覆盖。');
      let project: Project;
      const existing = await lstat(root).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      });
      if (existing) {
        if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error('目标不是安全的分集工程目录。');
        const opened = await this.projects.openReadOnly(root);
        if (opened.upgradeSourceVersion) throw new Error('请先升级所选旧分集，不能从后台覆盖原稿。');
        project = opened.project;
        // Another batch can reuse this episode operation ID. Before the first
        // receipt, only our exact pre-publication snapshot proves ownership.
        const owned = row.projectId ? project.id === row.projectId : row.priorSignature === digest(project);
        if (!owned || project.seriesTemplate?.episode?.operationId !== row.episode.operationId)
          throw new Error('同名目录属于另一份工程，未覆盖。');
      } else {
        if (needsProof || row.projectRoot || row.projectId)
          throw new Error('找不到记录中的原分集工程，请恢复原目录再核对；没有重新创建或写入。');
        const pin = templatePin(journal, row);
        const pinned = { ...row.episode, templateVersionId: row.episode.templateVersionId ?? templatePin(journal, row).templateVersionId };
        const episodePlanning = { deferUnboundVoice: row.attempt.input.allowPartial };
        project = (await this.projects.createAt(journal.parentDirectory, row.name, { name: row.name }, pin.templateRoot,
          pinned, episodePlanning, { isCurrent: template => digest(template) === pin.templateSignature,
            prepareCopy: (copiedRoot, planned) => {
              const pinnedAssets = pinnedEpisodeAssets(planned, row.attempt.input);
              const pinnedPaths = new Set(pinnedAssets.map(asset => asset.relativePath));
              return {
                allowMissingAsset: relativePath => {
                  if (pinnedPaths.has(relativePath)) {
                    retryPinnedInput = true;
                    return false;
                  }
                  missingCatalog.add(relativePath);
                  return true;
                },
                verifyCopy: async snapshot => {
                  try { await verifyCatalog(copiedRoot, pinnedAssets); }
                  catch (error) {
                    // The replacement may be a different version. Keep this
                    // exact failed input eligible for explicit recovery; no
                    // episode has been published or admitted yet.
                    retryPinnedInput = true;
                    throw error;
                  }
                  // Covers a crash after project.json lands but before createAt returns.
                  row.priorSignature = digest(snapshot);
                  await this.write(journal);
                },
              };
            },
          })).project;
      }
      // A formal Genesis receipt survives a crash between its Project commit and the batch journal write.
      const realRootSignature = digest(await productionRoot(root));
      if (row.canonicalRootSignature && row.canonicalRootSignature !== realRootSignature)
        throw new Error('记录中的分集根位置已改变，未覆盖。');
      const previous = row.pendingToken && project.genesisScriptSources?.find(source => source.lastOperationId === row.pendingToken || source.id === row.pendingToken);
      if (previous) {
        needsProof = true;
        row.sourceId = previous.id; row.resultingShotIds = previous.shots.map(item => item.shotId);
        this.bindPlannedShots(journal, row, previous);
        project = await this.seedEditorialCut(root, project, row.resultingShotIds);
        row.projectUpdatedAt = project.updatedAt;
        // Recovering an operation token does not establish the original saved contents.
        row.savedManifest = undefined;
        row.state = row.plannedComplete ? 'completed' : 'partial';
        row.uncertainty = undefined;
        await this.write(journal); return;
      }
      if (needsProof) {
        row.state = 'uncertain';
        row.uncertainty = '上次保存结果仍待核对，未找到该次写入的正式回执；没有重新写入。';
        await this.write(journal);
        return;
      }
      row.projectUpgrade = undefined;
      row.projectRoot = root;
      row.projectId = project.id;
      row.projectUpdatedAt = project.updatedAt;
      row.canonicalRootSignature ??= realRootSignature;
      row.savedManifest = undefined;
      row.state = 'running';
      row.retryMissingPinnedAsset = undefined;
      await this.write(journal);

      if (row.priorSignature && row.priorSignature !== digest(project))
        throw new Error('上次运行后工程已修改，未覆盖；请以新修订发起局部续作。');
      if (row.attempt.expectedProjectUpdatedAt && row.attempt.expectedProjectUpdatedAt !== project.updatedAt)
        throw new Error('分集已保存版本改变，未覆盖。');

      const projectFile = path.join(root, PROJECT_FILE_NAME);
      const originalBytes = readFileSync(projectFile);
      let formal = project;
      let active: AssetImportRevisionSnapshot = { project, revision: 0, openInstanceId: 1 };
      const snapshot = (candidate: string) => candidate === root && !this.editorOwns(root) &&
        (active.revision > 0 || readFileSync(projectFile).equals(originalBytes)) ? active : null;
      const local = this.projects.seriesWriter(this.coordinator, (_root, saved, revision) => {
        formal = saved; active = { ...active, project: saved, revision: revision ?? active.revision + 1 };
      });
      const importer = new AssetImportService({ projectService: local, getCurrentProjectSnapshot: snapshot });
      const changedAtSave: string[] = [];
      const scripts = new GenesisScriptService({ projects: local, importer, getSnapshot: snapshot, getSavedProject: () => formal,
        onContinuationRecordingConflict: ids => changedAtSave.push(...ids),
        settleRecoveredSave: (_root, saved) => { formal = saved; active = { ...active, project: saved, revision: active.revision + 1 }; return true; },
      });
      const input = row.attempt.input;
      const capture = { project, projectRoot: root, baseRevision: 0, openInstanceId: 1 };
      const { planned, slotInputs, unboundSlots } = await planEpisodeScript(scripts, capture, row.attempt, 'worker');
      const changedRecordings = row.attempt.changedRecordings;
      if (changedRecordings && !planned.update?.changed)
        throw new Error('所选补录文件在确认前已变化，未更改原对白。');
      const scripted = new Set(planned.plan.dialogues.map(row => String(row.ordinal)));
      const missingVoiceRows = Object.keys(slotInputs.audioByOrdinal).filter(ordinal => !scripted.has(ordinal));
      if (missingVoiceRows.length) throw new Error(`本集剧本没有配音槽所需的对白序号：${missingVoiceRows.join('、')}。`);
      const projected = planned.plan.candidateProject;
      if (projected && !row.sourceId) {
        // The final Genesis plan can select copied media (such as numbered
        // narration) that the scene/slot preflight could not see. Verify
        // those exact used bytes before committing the generated scenes.
        // The same check also covers a resumed, already copied base.
        const catalog = new Map(project.assets.map(asset => [asset.id, asset]));
        const selected = episodeDependencyAssets(projected, [
          ...presentationSelections(project),
          ...planned.plan.createdShotIds.map(id => ({ kind: 'whole-shot' as const, id })),
        ]).flatMap(asset => {
          const expected = catalog.get(asset.id);
          return expected ? [expected] : []; // stand-ins are generated, not copied
        });
        await verifyCatalog(root, selected);
      }
      const voicePickups = input.update ? (priorPickups ?? []).map(pickup => {
        if (pickup.shotId && pickup.dialogueId) return pickup;
        // Learn the formal identity only from a selected addition or from
        // the planner's explicit confirmation of the existing recording.
        const draft = planned.plan.dialogues.find(line => line.ordinal === pickup.ordinal);
        const matched = draft && planned.update?.rows.find(item => item.kind === 'dialogue' &&
          (item.status === 'add' || item.confirmedAudioAssetId !== undefined) && item.key === 'dialogue:' + draft.draftRowId);
        if (!matched?.shotId || !matched.targetId ||
          !projected?.shots.find(shot => shot.id === matched.shotId)?.dialogues.some(line => line.id === matched.targetId)) return pickup;
        return { ...pickup, shotId: matched.shotId, dialogueId: matched.targetId };
      }) : unboundSlots.map(slot => {
        const pending = planned.plan.dialogues.find(line => line.ordinal === slot.ordinal);
        return { ...slot, shotId: pending?.shotId ?? undefined, dialogueId: pending?.dialogueId ?? undefined };
      });
      const missingPickups = voicePickups.flatMap(pickup => {
        const shot = projected?.shots.find(item => item.id === pickup.shotId);
        const line = shot?.dialogues.find(item => item.id === pickup.dialogueId);
        return line?.preparedAudio || line?.audioClipId && shot?.audioClips.some(clip => clip.id === line.audioClipId)
          ? [] : [`第 ${pickup.ordinal} 句缺少“${pickup.label}”配音，保留工程待补录。`];
      });
      row.voicePickups = voicePickups.length ? voicePickups : undefined;
      const savedLines: string[] = [];
      const ordinals = changedRecordings && new Map(planned.plan.dialogues.map(draft => ['dialogue:' + draft.draftRowId, draft.ordinal]));
      const updateNotices = planned.update?.rows.flatMap(item => {
        const details = item.details ?? [];
        const ordinal = ordinals?.get(item.key);
        if (!ordinal) return details;
        if (item.status === 'update' || item.status === 'add') savedLines.push(`第 ${ordinal} 句已保存。`);
        const id = input.audioByOrdinal?.[String(ordinal)]?.audioAssetId;
        return id && changedRecordings?.includes(id)
          ? [`第 ${ordinal} 句补录文件在确认前已变化。${details.join('')}`] : details;
      }) ?? [];
      row.notices = [...missingPickups,
        ...(missingCatalog.size ? [`已跳过 ${missingCatalog.size} 个缺失的目录素材（本集未使用）。`] : []),
        ...updateNotices,
        ...planned.plan.dialogues.flatMap(item => item.issueCode && item.issueMessage ? [item.issueMessage] : []),
        ...planned.plan.performances.flatMap(item => item.issueMessage ? [item.issueMessage] : []),
        ...planned.plan.parsed.sceneParseIssues.map(item => item.message)].slice(0, 32).map(value => value.slice(0, 1000));
      row.plannedComplete = !missingPickups.length && !(planned.update?.hasIssues ?? planned.plan.hasIssues);
      if (!row.plannedComplete && !input.allowPartial) {
        if (input.update) row.voicePickups = priorPickups;
        row.pendingToken = undefined; row.state = 'partial'; await this.write(journal); return;
      }
      if (!input.update) {
        const evidence = captureRoughCutGaps(planned.plan);
        row.gaps = evidence.gaps;
        row.omittedGaps = evidence.omitted;
        row.historicalOmittedGaps = evidence.historicalOmitted;
      }
      row.pendingToken = planned.token;
      row.priorSignature = digest(project);
      await this.write(journal);
      needsProof = true;
      const result = await scripts.commit({ ...capture, token: planned.token, allowPartialConfirm: input.allowPartial,
        updateSourceId: input.update?.sourceId });
      if (!result.ok) {
        needsProof = result.uncertain === true;
        // Only a declined pre-save recording check with confirmed rollback may
        // replan once. Keep the accepted inputs and original revision guards.
        if (!needsProof && input.update && input.allowPartial && !changedRecordings && changedAtSave.length) {
          row.attempt.changedRecordings = changedAtSave;
          row.pendingToken = undefined;
          row.voicePickups = priorPickups;
          return this.perform(journal, row);
        }
        throw new Error(result.message);
      }
      project = (await this.projects.openReadOnly(root)).project;
      const formalSource = project.genesisScriptSources?.find(source => source.lastOperationId === planned.token || source.id === planned.token ||
        source.id === result.updateSourceId);
      const sameFormalSave = Boolean(formalSource) && digest(project) === digest(formal);
      if (formalSource) this.bindPlannedShots(journal, row, formalSource);
      row.sourceId = formalSource?.id ?? row.sourceId;
      row.resultingShotIds = formalSource?.shots.map(shot => shot.shotId) ?? result.createdShotIds;
      project = await this.seedEditorialCut(root, project, row.resultingShotIds);
      row.projectUpdatedAt = project.updatedAt;
      if (sameFormalSave) {
        row.savedManifest = digest(project);
        row.notices = [...row.notices, ...savedLines].slice(0, 32);
      }
      row.state = row.plannedComplete ? 'completed' : 'partial';
      await this.write(journal);
    } catch (error) {
      row.state = needsProof ? 'uncertain' : row.sourceId ? 'partial' : 'failed';
      row.retryMissingPinnedAsset = retryPinnedInput && !row.projectRoot && !row.projectId ? true : undefined;
      if (needsProof) row.uncertainty = message(error);
      else {
        if (row.attempt.input.update) row.voicePickups = priorPickups;
        row.pendingToken = undefined;
        row.notices = [message(error)];
      }
      await this.write(journal);
    }
  }
}
