import { renderLocalSpeech, speak } from './episode-local-voice';
import { probeWavBytes } from './audio-inprocess-mixer';
import { tmpdir } from 'node:os';
import { completeVerifiedMp3Levels, analyzeMouthPosePcm, dialogueAnalysisCacheKey, dialogueEnergy, type DialogueEnergySliceOptions } from './analyze-mouth-pose-pcm';
import type { FFmpegAdapter } from './FFmpegAdapter';
import { IncrementalTtsService } from './IncrementalTtsService';
import { cacheOwner } from './export-cache-budget';
import type { ProductionCacheManager } from './ProductionCacheManager';
import { lstatSync, mkdtempSync, realpathSync } from 'node:fs';
import { pinOwnedDirectory, OwnedDirectoryChangedError, OwnedTreeLedger } from './owned-directory';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, copyFile, link, open, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { EpisodeRequirementGapSchema, EpisodeShotGapSchema } from '../../shared/episode-compile-sheet';
import type { EpisodeSheet, EpisodeProductionRequest, EpisodeCompileCreateRequest } from '../../shared/episode-production';
import { declaredMimeTypeForAssetPath } from '../../shared/asset-import-api';
import { planMixedEpisodeSheet, stageEpisodeVoices } from '../../domain/scene/mixedEpisodeCompile';
import { missingGraphicOverrides, missingGraphicUses } from '../../domain/export-preparation';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { collectProjectResourceClosure, projectShotAssetClosure } from '../../domain/services/ProjectResourceImportPlanner';
import { prepareEpisodeCast } from './EpisodeCompileCast';
import { parseScriptPerformanceScenes, parseScriptSceneInput } from '../../domain/scene/scriptPerformanceInput';
import { ProjectService } from './ProjectService';
import { AtomicWriteCommitRejectedError, ProjectFileSystemService } from './ProjectFileSystemService';
import { selectedSourceVersion, withSelectedSourceDigest, SelectedSourceAccessDenied, SelectedSourceChangedError, copyScopedSelectedSource, readScopedSelectedSourceBytes, verifyScopedSelectedSourceDigest } from './selected-source-version';
import { AssetImportFileSystemService } from './AssetImportFileSystemService';
import { AssetImportService } from './AssetImportService';
import { MediaInspectionService } from './MediaInspectionService';
import { ProjectOperationCoordinator } from './ProjectOperationCoordinator';
import type { ActorDraft, PartialEpisode, EpisodeCompileRecoveryStore, RejectedPreparation } from '../ipc/desktop-automation-production-recovery';
import { isInsideDirectory } from './project-asset-path';
import { z } from 'zod';
import type { AudioMetadataProbe } from './AssetMetadataService';
import { ActorPosePreviewRequired } from './FlaGraphicInstanceCommitService';
import { assembleT01Actor, episodePosePlan, expressionImageId, type EpisodeCastInput } from './EpisodeCastService';
import { episodeTimeline, type EpisodeActor, type MissingEpisodeExpression } from './episode-timeline';

type Services = Pick<EpisodeCastInput, 'flaImportService' | 'partPreviewService' | 'rasterizer'> & {
  /** Only delivered projects use the new layout; private assembly remains inline. */
  structureFiles?: boolean;
  createActorSession?: () => Pick<EpisodeCastInput, 'flaImportService' | 'partPreviewService' | 'rasterizer'> & { close(): void };
  audioProbe: AudioMetadataProbe & Partial<Pick<FFmpegAdapter, 'prepareDialogueAudio' | 'prepareDialogueAudioBatch' | 'decodeMouthPosePcm' | 'decodeMouthPosePcmFromWavBytes'>>;
  productionCache?: ProductionCacheManager;
};
type Progress = { status: 'running' | 'failed' | 'completed' | 'cancelled'; phase: string; projectRoot?: string; projectId?: string;
  actorDrafts?: { role: string; folder: string }[]; failedActors?: string[]; partialDraft?: { folder: string; shots: string[] };
  actorPreviews?: Array<{ role: string } & ActorPosePreviewRequired['preview']>;
  throughPublicationMs?: number;
  preservedDrafts?: { role: string; folder: string }[];
  receiptPath?: string; shotCount?: number; message?: string; operationId?: string;
  delivery?: 'editable-project' | 'editable-project-with-gaps'; saveStatus?: 'saved'; next?: string;
  gaps?: CompileGaps; cleanupPending?: true; preparedMedia?: RejectedPreparation['preparedMedia'] };
class EpisodeCancelled extends Error {}
class EpisodeCompileRejected extends Error {}
const strictRejection = '严格制作单有缺项，未发布新工程。';
class StrictCompileRejected extends EpisodeCompileRejected {
  constructor(readonly result: RejectedPreparation) { super(strictRejection); }
}
type Access = {
  canOperate: (file: string, level: number, projectId?: string, subtree?: boolean) => boolean;
  canOperateLexical: (file: string, level: number, projectId?: string, subtree?: boolean) => boolean;
};
class EpisodeAccessDenied extends Error {
  constructor(level: 4 | 5) { super('AGENT_ACCESS_REQUIRED_L' + level); }
}

const MAX_EPISODE_REUSE_JSON_BYTES = 64 * 1024 * 1024;

const failedMediaSchema = z.object({ key: z.string(), sourceName: z.string(), code: z.string() });
const recordingIssueSchema = z.object({ ordinal: z.int().positive(), shotId: z.uuid(), dialogueId: z.uuid(),
  audioAssetId: z.uuid(), reason: z.enum(['missing', 'changed-or-unavailable']) });
const compileGapsSchema = z.object({ pendingMouthAnalysis: z.array(z.int().positive()).optional(), missingRecordings: z.array(z.int().positive()), shotKeys: z.array(z.string()),
  unverifiedAuthorizationRefs: z.array(z.int().positive()).optional(), pendingDeliveryChecks: z.array(z.int().positive()).optional(),
  failedMedia: z.array(failedMediaSchema).optional(), recordingIssues: z.array(recordingIssueSchema).optional(),
  requirements: z.array(EpisodeRequirementGapSchema).optional(), shotIssues: z.array(EpisodeShotGapSchema).optional(),
  assetsDirectoryMissing: z.literal(true).optional() });
type CompileGaps = z.infer<typeof compileGapsSchema>;
type RecordingIssue = z.infer<typeof recordingIssueSchema>;

const compileReceiptSchema = z.object({ version: z.literal(2), hash: z.string().regex(/^[0-9a-f]{64}$/u), operationId: z.uuid(),
  projectId: z.uuid(), delivery: z.enum(['editable-project', 'editable-project-with-gaps']),
  shots: z.array(z.object({ key: z.string(), shotId: z.uuid().nullish() })),
  dialogues: z.array(z.object({ ordinal: z.int().positive(), shotId: z.uuid().nullish(), dialogueId: z.uuid().nullish(),
    audioClipId: z.uuid().nullish(), audioAssetId: z.uuid().nullish() })),
  media: z.array(z.union([
    z.object({ assetId: z.uuid(), sha256: z.string().regex(/^[0-9a-f]{64}$/u), key: z.string().optional(), sourceName: z.string().optional() }),
    failedMediaSchema.extend({ importStatus: z.literal('rejected') }),
  ])),
  gaps: compileGapsSchema.optional(),
});


type Submission = Extract<EpisodeProductionRequest['action'], { kind: 'submit' }>;
type CompileSubmission = Extract<EpisodeCompileCreateRequest['action'], { kind: 'submit' }>;
type LegacyAdmission = {
  retainActors: (records: ActorDraft[]) => Promise<void>;
  beforeDelivery: () => Promise<void>;
  partialEpisode?: PartialEpisode;
  actorDrafts?: ActorDraft[]; destination: string; replayOnly: boolean; observedExisting: boolean;
  operationId: string; projectId?: string; bindProject: (projectId: string) => Promise<void>;
};
const pathKey = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
function canonicalSourceParent(file: string) {
  // Canonicalize only the parent, never an unconfirmed cloud leaf.
  try { return realpathSync.native(path.dirname(file)); }
  catch { throw new EpisodeAccessDenied(4); }
}
function assertLexicalEpisodeSource(access: Access, file: string, projectId?: string) {
  if (!access.canOperateLexical(file, 4, projectId)) throw new EpisodeAccessDenied(4);
  const canonicalParent = canonicalSourceParent(file);
  if (!access.canOperateLexical(path.join(canonicalParent, path.basename(file)), 4, projectId)) throw new EpisodeAccessDenied(4);
}
function assertCompileSources(access: Access, sources: string[]) {
  // Only this synchronous guard shares a subtree decision. Recheck both
  // spellings after every await, falling back to leaves on any exception.
  const covered = new Map<string, boolean>();
  for (const file of new Set(sources)) {
    if (path.resolve(file) !== file || !path.basename(file)) {
      assertLexicalEpisodeSource(access, file);
      continue;
    }
    const parent = path.dirname(file);
    if (!covered.has(parent)) {
      let allowed = access.canOperateLexical(parent, 4, undefined, true);
      if (allowed) {
        const canonical = canonicalSourceParent(file);
        allowed = canonical === parent || access.canOperateLexical(canonical, 4, undefined, true);
      }
      covered.set(parent, allowed);
    }
    if (!covered.get(parent)) assertLexicalEpisodeSource(access, file);
  }
}
function destinationExists(file: string) {
  try { lstatSync(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new OwnedDirectoryChangedError(); return false; }
}
function legacyDestination(action: Submission, access: Access) {
  const rawParent = path.resolve(action.parentDirectory);
  const target = (parent: string) => path.join(parent, action.sheet.name + '.pandastage');
  const check = (parent: string) => {
    if (!access.canOperateLexical(parent, 5) || !access.canOperateLexical(parent, 4) ||
        !access.canOperateLexical(target(parent), 5, undefined, true) ||
        !access.canOperateLexical(target(parent), 4, undefined, true)) throw new EpisodeAccessDenied(5);
  };
  check(rawParent);
  const canonicalParent = realpathSync.native(rawParent);
  check(canonicalParent);
  return target(canonicalParent);
}
function pinCompileScope(action: CompileSubmission, access: Access) {
  const rawParent = path.resolve(action.parentDirectory);
  const rawDest = path.join(rawParent, action.name + '.pandastage');
  const checkGrant = (a: Access, parent: string, dest: string, level: 4 | 5) => {
    if (!a.canOperateLexical(parent, level) || !a.canOperateLexical(dest, level, undefined, true)) throw new EpisodeAccessDenied(level);
  };
  checkGrant(access, rawParent, rawDest, 4); checkGrant(access, rawParent, rawDest, 5);
  const parent = realpathSync.native(rawParent);
  const destination = path.join(parent, action.name + '.pandastage');
  checkGrant(access, parent, destination, 4); checkGrant(access, parent, destination, 5);
  const parentIdentity = pinOwnedDirectory(parent);
  const assertParent = () => {
    parentIdentity();
    try { if (pathKey(realpathSync.native(rawParent)) !== pathKey(parent)) throw new OwnedDirectoryChangedError(); }
    catch { throw new OwnedDirectoryChangedError(); }
  };
  const existing = destinationExists(destination);
  let destinationIdentity = existing ? pinOwnedDirectory(destination) : undefined;
  const assertCurrent = () => {
    assertParent();
    if (destinationIdentity) destinationIdentity();
    else if (destinationExists(destination)) throw new OwnedDirectoryChangedError();
  };
  const assertGrant = (current: Access, level: 4 | 5) => {
    checkGrant(current, rawParent, rawDest, level); checkGrant(current, parent, destination, level);
  };
  const retainReservation = (check: () => void) => {
    assertParent();
    if (destinationIdentity) throw new OwnedDirectoryChangedError();
    check(); destinationIdentity = pinOwnedDirectory(destination);
  };
  const releaseUnpublished = () => {
    assertParent();
    if (!existing && !destinationExists(destination)) destinationIdentity = undefined;
  };
  return { parent, destination, assertParent, assertCurrent, assertGrant, retainReservation, releaseUnpublished };
}
type CompileScope = ReturnType<typeof pinCompileScope>;


function originalDestination(action: CompileSubmission, access: Access) {
  const raw = path.resolve(action.parentDirectory, action.name + '.pandastage');
  assertReadDestination(access, raw);
  const rawParent = path.dirname(raw), parent = realpathSync.native(rawParent);
  const destination = path.join(parent, path.basename(raw));
  assertReadDestination(access, destination);
  const pinnedParent = pinOwnedDirectory(parent);
  const assertOriginal = () => {
    assertReadDestination(access, raw); assertReadDestination(access, destination);
    pinnedParent();
    if (pathKey(realpathSync.native(rawParent)) !== pathKey(parent)) throw new OwnedDirectoryChangedError();
  };
  return { destination, assertOriginal };
}

function assertReadDestination(access: Access, destination: string, projectId?: string) {
  if (!path.isAbsolute(destination) || !destination.toLowerCase().endsWith('.pandastage') ||
      !access.canOperateLexical(destination, 4, projectId, true)) throw new EpisodeAccessDenied(4);
}

function deliveryGuards(destination: string, access: Access, expectedProjectId?: string) {
  const assertOwned = pinOwnedDirectory(destination);
  const assertTarget = () => { assertReadDestination(access, destination, expectedProjectId); assertOwned(); };
  const assertSource = (file: string, lexicalOnly: boolean) => {
    assertTarget();
    if (!isInsideDirectory(destination, file)) throw new EpisodeAccessDenied(4);
    if (lexicalOnly) assertLexicalEpisodeSource(access, file, expectedProjectId);
    else if (!access.canOperate(file, 4, expectedProjectId)) throw new EpisodeAccessDenied(4);
  };
  return { assertTarget, assertSource };
}

function deliveryFiles(destination: string, access: Access, assertTarget: () => void,
  assertSource: (file: string, lexicalOnly: boolean) => void, expectedProjectId?: string) {
  // Verify each referenced delivery file once, independent of offline import sources.
  const verified = new Map<string, { reason?: RecordingIssue['reason']; assertCurrent?: () => void; authorize: () => void }>();
  const assetsRoot = path.join(destination, 'assets');
  // A missing owned directory is a missing delivery dependency, not a
  // failed canonicalization of an external source. Check the durable target
  // and scoped grant before observing even its absence; reject a replacement.
  assertTarget();
  if (!access.canOperateLexical(assetsRoot, 4, expectedProjectId, true)) throw new EpisodeAccessDenied(4);
  const assetsDirectoryMissing = !destinationExists(assetsRoot);
  const assertAssets = assetsDirectoryMissing
    ? () => { if (destinationExists(assetsRoot)) throw new OwnedDirectoryChangedError(); }
    : pinOwnedDirectory(assetsRoot);
  const verifyAsset = async (asset: { id: string; relativePath: string }, digest: string) => {
    let evidence = verified.get(asset.id);
    if (!evidence) {
      const file = path.resolve(destination, asset.relativePath);
      if (!isInsideDirectory(assetsRoot, file)) throw new EpisodeCompileRejected('原素材路径超出工程素材目录。');
      const authorize = () => {
        assertTarget(); assertAssets();
        if (!access.canOperateLexical(file, 4, expectedProjectId)) throw new EpisodeAccessDenied(4);
        if (!assetsDirectoryMissing) assertSource(file, true);
      };
      authorize();
      try {
        if (assetsDirectoryMissing) {
          evidence = { reason: 'missing', authorize };
        } else {
          const stat = lstatSync(file);
          if (!stat.isFile() || stat.isSymbolicLink()) evidence = { reason: 'changed-or-unavailable', authorize };
          else {
            const result = await verifyScopedSelectedSourceDigest(file, assertSource, digest);
            evidence = result.matches ? { assertCurrent: result.assertCurrentSync, authorize } : { reason: 'changed-or-unavailable', authorize };
          }
        }
      } catch (error) {
        if (error instanceof SelectedSourceAccessDenied || error instanceof EpisodeAccessDenied || error instanceof OwnedDirectoryChangedError) throw error;
        evidence = { reason: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'changed-or-unavailable', authorize };
      }
      verified.set(asset.id, evidence);
    }
    return evidence;
  };
  return { verifyAsset, assetsDirectoryMissing, checkFiles() {
    for (const evidence of verified.values()) { evidence.authorize(); evidence.assertCurrent?.(); }
    assertTarget(); assertAssets();
  } };
}

async function checkEpisodeDelivery(root: string, project: PreparedActor['project'], access: Access, hints: string[] = []) {
  const { assertTarget, assertSource } = deliveryGuards(root, access);
  const { verifyAsset, checkFiles } = deliveryFiles(root, access, assertTarget, assertSource);
  const uses = new Map<string, string[]>();
  const missing: string[] = [];
  for (const shot of project.shots) {
    const closure = projectShotAssetClosure(project, shot.id, 'delivery');
    if (!closure || closure.issueCount) missing.push('镜头“' + shot.name + '”的素材引用不完整');
    for (const id of closure?.assetIds ?? []) {
      const locations = uses.get(id) ?? [];
      locations.push('镜头“' + shot.name + '”');
      uses.set(id, locations);
    }
  }
  for (const asset of project.assets) {
    const locations = uses.get(asset.id);
    if (!locations) continue;
    const reason = asset.sha256 ? (await verifyAsset(asset, asset.sha256)).reason : 'changed-or-unavailable';
    if (reason) missing.push((reason === 'missing' ? '缺少素材' : '素材已变化或无法核实') + '：' +
      asset.relativePath + '，影响' + locations.join('、'));
  }
  checkFiles();
  for (const item of project.animations) {
    if (!('missingStructureFile' in item) || !item.missingStructureFile) continue;
    const impacts = missingGraphicUses(project, item.id);
    if (impacts.length) missing.push('缺少元件结构“' + item.name + '”：structures/' + item.missingStructureFile.sha256 +
      '.json，影响' + impacts.join('、'));
  }
  for (const item of missingGraphicOverrides(project))
    missing.push('缺少元件手调：structures/' + item.sha256 + '.json，影响' + item.location);
  if (missing.length) throw Error([...hints, ...missing].join('；') + '。补回后可重新核对原单。');
  return { checkFiles, uses };
}

/** Recovery checks the allowed target, its referenced images and its recording bytes.
 * An offline source or loss of write permission cannot require rebuilding it. */
async function recoverCompile(destination: string, hash: string, operationId: string, access: Access, expectedProjectId?: string): Promise<{ progress: Progress; assertCurrent: () => void }> {
  assertReadDestination(access, destination, expectedProjectId);
  const { assertTarget, assertSource } = deliveryGuards(destination, access, expectedProjectId);
  const receiptPath = path.join(destination, 'episode-receipt.json');
  const receipt = await readScopedSelectedSourceBytes(receiptPath, assertSource, MAX_EPISODE_REUSE_JSON_BYTES);
  let prior: z.infer<typeof compileReceiptSchema>;
  try { prior = compileReceiptSchema.parse(JSON.parse(receipt.bytes.toString('utf8'))); }
  catch { throw new EpisodeCompileRejected('原制作单回执无法读取。'); }
  if (prior.hash !== hash || prior.operationId !== operationId || (expectedProjectId && prior.projectId !== expectedProjectId))
    throw new EpisodeCompileRejected('目标工程已有其他制作单，请另存副本。');
  const projectFile = await readScopedSelectedSourceBytes(path.join(destination, 'project.json'), assertSource, MAX_EPISODE_REUSE_JSON_BYTES);
  const saved = await new ProjectService().openReadOnly(destination, projectFile.bytes)
    .catch(() => { throw new EpisodeCompileRejected('原工程无法读取。'); });
  if (saved.project.id !== prior.projectId || prior.shots.some(row => row.shotId &&
      !saved.project.shots.some(shot => shot.id === row.shotId))) throw new EpisodeCompileRejected('原工程或镜头身份已变更，请核对回执。');
  if (prior.dialogues.some(row => {
    if (!row.dialogueId) return false;
    const shot = saved.project.shots.find(shot => shot.id === row.shotId);
    const line = shot?.dialogues.find(line => line.id === row.dialogueId);
    return !line || (row.audioClipId && (line.audioClipId !== row.audioClipId ||
      shot?.audioClips.find(clip => clip.id === row.audioClipId)?.assetId !== row.audioAssetId));
  }) || prior.media.some(row => 'assetId' in row && !saved.project.assets.some(asset =>
    asset.id === row.assetId && asset.sha256 === row.sha256))) throw new EpisodeCompileRejected('原单的对白或素材身份已变更，保留现有工程。');

  const { verifyAsset, assetsDirectoryMissing, checkFiles } = deliveryFiles(destination, access, assertTarget, assertSource, expectedProjectId);
  const recordingIssues: RecordingIssue[] = [];
  for (const row of prior.dialogues) {
    if (!row.audioAssetId || !row.audioClipId || !row.dialogueId || !row.shotId) continue;
    const asset = saved.project.assets.find(item => item.id === row.audioAssetId);
    if (asset?.kind !== 'audio' || !asset.sha256) throw new EpisodeCompileRejected('原录音身份无法核实，保留现有工程。');
    const evidence = await verifyAsset(asset, asset.sha256);
    if (evidence.reason) recordingIssues.push({ ordinal: row.ordinal, shotId: row.shotId, dialogueId: row.dialogueId,
      audioAssetId: row.audioAssetId, reason: evidence.reason });
  }
  const assertCurrent = () => {
    checkFiles();
    receipt.assertCurrentSync(); projectFile.assertCurrentSync(); assertTarget();
  };
  // Verify images, actor parts and independent soundtrack clips referenced by saved shots,
  // without going back to the source library or using temporary preparation.
  const shotAssets = saved.project.shots.map(shot => ({ shotId: shot.id,
    ids: projectShotAssetClosure(saved.project, shot.id)!.assetIds }));
  const referenced = new Set(shotAssets.flatMap(shot => [...shot.ids]));
  const missingOriginalAssetIds = new Set<string>();
  const missingMedia: (z.infer<typeof failedMediaSchema> & { shotKeys?: string[] })[] = [];
  const soundtracks = new Set(saved.project.shots.flatMap(shot =>
    [...shot.audioClips, ...(shot.retainedBeyondDuration?.audioClips ?? [])]
      .filter(clip => clip.role === 'sfx' || clip.role === 'bgm').map(clip => clip.assetId)));
  for (const row of prior.media) {
    if (!('assetId' in row)) continue;
    if (assetsDirectoryMissing) missingOriginalAssetIds.add(row.assetId);
    if (!referenced.has(row.assetId)) continue;
    const asset = saved.project.assets.find(item => item.id === row.assetId);
    if (asset?.kind !== 'image' && !(asset?.kind === 'audio' && soundtracks.has(asset.id))) continue;
    const { reason } = await verifyAsset(asset, row.sha256);
    if (!reason) continue;
    const code = asset.kind === 'audio'
      ? reason === 'missing' ? 'ASSET_AUDIO_SOURCE_MISSING' : 'ASSET_AUDIO_READ_FAILED'
      : reason === 'missing' ? 'ASSET_CANVAS_IMAGE_SOURCE_MISSING' : 'ASSET_CANVAS_IMAGE_READ_FAILED';
    missingOriginalAssetIds.add(asset.id);
    const affected = new Set(shotAssets.filter(shot => shot.ids.has(asset.id)).map(shot => shot.shotId));
    missingMedia.push({ key: row.key ?? asset.id, sourceName: path.basename(row.sourceName ?? asset.relativePath), code,
      shotKeys: prior.shots.filter(shot => shot.shotId && affected.has(shot.shotId)).map(shot => shot.key) });
  }
  assertCurrent();
  const missingAssetShots = missingOriginalAssetIds.size ? new Set(shotAssets.filter(shot =>
    [...shot.ids].some(id => missingOriginalAssetIds.has(id))).map(shot => shot.shotId)) : undefined;
  const hasNewGaps = recordingIssues.length > 0 || assetsDirectoryMissing || missingMedia.length > 0;
  const gaps = hasNewGaps ? {
    ...prior.gaps, missingRecordings: [...new Set([...(prior.gaps?.missingRecordings ?? []), ...recordingIssues.map(row => row.ordinal)])].sort((a, b) => a - b),
    shotKeys: [...new Set([...(prior.gaps?.shotKeys ?? []), ...prior.shots.filter(row =>
      recordingIssues.some(issue => row.shotId === issue.shotId) || (row.shotId && missingAssetShots?.has(row.shotId))).map(row => row.key)])],
    ...(missingMedia.length && { failedMedia: [...(prior.gaps?.failedMedia ?? []), ...missingMedia] }),
    ...(recordingIssues.length && { recordingIssues }), ...(assetsDirectoryMissing && { assetsDirectoryMissing: true as const }),
  } : prior.gaps;
  return { assertCurrent, progress: { status: 'completed', phase: '复用', operationId, projectId: saved.project.id, projectRoot: destination,
    receiptPath, shotCount: saved.project.shots.length, saveStatus: 'saved',
    delivery: hasNewGaps ? 'editable-project-with-gaps' : prior.delivery, next: 'open-editor', ...(gaps && { gaps }) } };
}


async function prepareLocalVoices(action: CompileSubmission, preparedSyntax: typeof parseScriptSceneInput, directory: string, cache: ProductionCacheManager | undefined,
  owner: string, assertAccess: () => void, ledger: OwnedTreeLedger,
  onReady: (file: string, digest: string, durationMs: number, ordinals: number[]) => Promise<void>) {
  const batch = action.voiceBatch!;
  const script = parseScriptPerformanceScenes(preparedSyntax(action.sheet.shots.map(row => row.script).join('\n---\n')), []);
  const lines = batch.lines.filter(line => !Object.hasOwn(action.recordings, line.ordinal));
  const shots = lines.map(line => {
    const actual = script.dialogues.find(row => row.ordinal === line.ordinal);
    if (!actual || actual.speakerName !== line.speaker || actual.text !== line.text)
      throw new EpisodeCompileRejected('本机配音授权与当前台词或说话人不一致。');
    return { ...line, thought: action.sheet.shots[actual.blockIndex - 1]?.performance?.mode === 'thought' };
  });
  const versions = new Map<string, string>();
  const scope = createHash('sha256').update(pathKey(path.dirname(directory))).digest('hex');
  let localWaitMs = 0;
  const result = await IncrementalTtsService.renderWindowsBatch({ name: action.name, voice: batch.voice, shots },
    directory, cache, scope, assertAccess, async (missing, accept) => {
      const start = performance.now();
      await renderLocalSpeech(batch.voice, missing, accept, assertAccess);
      localWaitMs = Math.round(performance.now() - start);
    }, owner, async (file, bytes, inputs) => {
      assertAccess();
      const handle = await open(file, 'wx', 0o600);
      try {
        ledger.trackFile(file, await handle.stat({ bigint: true }));
        assertAccess(); await handle.writeFile(bytes); await handle.sync();
      } finally { await handle.close(); }
      assertAccess(); ledger.assertFile(file);
      const digest = createHash('sha256').update(bytes).digest('hex');
      versions.set(file, withSelectedSourceDigest(selectedSourceVersion(lstatSync(file, { bigint: true })), digest));
      await onReady(file, digest, Math.floor(probeWavBytes(bytes).durationSeconds * 1000), inputs.map(i => lines[i]!.ordinal));
    });
  const ready = lines.flatMap((line, i) => result.completed.has(result.requestOrdinals[i]!)
    ? [{ ordinal: line.ordinal, file: result.recordings[i]! }] : []);
  return { ready, versions, receipt: { provider: batch.provider, voice: batch.voice, localWaitMs,
    lines: lines.length, distinct: new Set(result.requestOrdinals).size, cacheMisses: result.requestCount,
    completedOrdinals: ready.map(row => row.ordinal), externalCalls: 0, externalWaitMs: 0 } };
}

/** Only a submitted key and the exact imported version can transfer a source
 * identity to this new project. Conflicting declarations have no safe default.
 * Keep permission checks in the native planner, including for mapped assets. */
function bindPreparedMedia(sheet: CompileSubmission['sheet'], prepared: Awaited<ReturnType<typeof importMedia>>) {
  const bindings = new Map<string, string | undefined>();
  const assets = new Map(prepared.project.assets.map(asset => [asset.id, asset]));
  for (const row of sheet.shots) {
    for (const ref of row.references ?? []) {
      if (ref.kind !== 'asset') continue;
      const id = prepared.media.get(ref.key);
      const match = id && assets.get(id)?.sha256 === ref.sha256 ? id : undefined;
      bindings.set(ref.id, bindings.has(ref.id) && bindings.get(ref.id) !== match ? undefined : match);
    }
  }
  if (!bindings.size) return sheet;
  const mapped = structuredClone(sheet);
  for (const row of mapped.shots) {
    for (const ref of row.references ?? []) {
      if (ref.kind === 'asset') ref.id = bindings.get(ref.id) ?? ref.id;
    }
    for (const item of row.requirements ?? []) {
      if (item.kind === 'background' && item.edit?.assetId)
        item.edit.assetId = bindings.get(item.edit.assetId) ?? item.edit.assetId;
    }
    for (const slot of [row.scene?.background, ...Object.values(row.scene?.props ?? {})]) {
      if (slot && slot !== 'skip' && slot.kind === 'image') slot.assetId = bindings.get(slot.assetId) ?? slot.assetId;
    }
  }
  return mapped;
}

async function importMedia(root: string, sheet: Pick<EpisodeSheet, 'name' | 'media'>, recordings: string[], audioProbe: AudioMetadataProbe, assertAccess: () => void, assertSourceAccess: (source: string, lexicalOnly: boolean) => void,
  { assertOwned, ledger, allowInvalidMedia, knownAudioDurationMs, assembly }: {
    assertOwned?: () => void;
    ledger?: OwnedTreeLedger;
    allowInvalidMedia?: boolean;
    knownAudioDurationMs?: (sha256: string) => number | undefined;
    assembly?: Awaited<ReturnType<ProjectService['createAt']>>;
  }) {
  assertAccess();
  const inputGuards: (() => void)[] = [];
  const stagedVersions = new Map<string, string>();
  const staged: string[] = [];
  const preparedSources = new Map<string, string>();
  for (const source of Object.values(sheet.media)) {
    assertAccess();
    const directory = assertOwned ? mkdtempSync(path.join(root, '.input-')) : await mkdtemp(path.join(root, '.input-'));
    const assertInput = assertOwned ? pinOwnedDirectory(directory) : undefined;
    if (assertInput) { inputGuards.push(assertInput); ledger?.trackDirectory(directory, assertInput); }
    // The original basename is the formal import display name; unique private
    // directories avoid collisions without persisting any staging pathname.
    const destination = path.join(directory, path.basename(source));
    assertAccess();
    try {
      const sourceGuard = assertInput ? (file: string, lexicalOnly: boolean) => { assertInput(); assertSourceAccess(file, lexicalOnly); } : assertSourceAccess;
      const version = await copyScopedSelectedSource(source, destination, sourceGuard, assertInput && assertOwned ? () => { assertOwned(); assertInput(); } : undefined,
        ledger ? { retainDigest: true, onOwnedFile: (file, identity) => ledger.trackFile(file, identity), onUnverifiedFile: file => ledger.forgetFile(file) } : undefined);
      if (assertOwned) stagedVersions.set(destination, version);
    }
    catch (error) {
      assertAccess();
      if (error instanceof SelectedSourceAccessDenied || error instanceof SelectedSourceChangedError) throw error;
      throw new Error('无法安全准备所选素材。', { cause: error });
    }
    staged.push(destination);
    preparedSources.set(destination, source);
  }
  assertAccess();
  const created = assertOwned ? await new ProjectService().create(path.join(root, 'Assembly.pandastage'), { name: sheet.name }, assertAccess, undefined, ledger)
    : assembly ?? await new ProjectService().createAt(root, 'Assembly', { name: sheet.name });
  assertAccess();
  const assertAssembly = assertOwned ? pinOwnedDirectory(created.projectRoot) : undefined;
  const assertAssets = assertOwned ? pinOwnedDirectory(path.join(created.projectRoot, 'assets')) : undefined;
  const assertImportedRoot = () => { assertOwned?.(); assertAssembly?.(); assertAssets?.(); };
  const assertInputs = () => { for (const guard of inputGuards) guard(); };
  let active = { project: created.project, revision: 0, openInstanceId: 1 };
  const projectService = new ProjectService({ ...(assertOwned ? { fileSystem: new ProjectFileSystemService({}, {
    write: () => { assertImportedRoot(); assertAccess(); }, cleanup: assertImportedRoot,
    ...(ledger ? { trackFile: ledger.trackFile.bind(ledger), assertFile: ledger.assertFile.bind(ledger),
      finalizeDocument: ledger.finalizeDocument.bind(ledger), forgetFile: ledger.forgetFile.bind(ledger) } : {}),
  }) } : {}), onProjectSaved: (_root, project, revision) => {
    active = { ...active, project, revision: revision ?? active.revision + 1 };
  } });
  const importer = new AssetImportService({ projectService, audioProbe, knownAudioDurationMs,
    ...(ledger && { preparedSources }),
    ...(ledger && { transferPrepared: async (source: string, target: string, sha256: string) => {
      if (!stagedVersions.has(source)) return false;
      const guard = () => { assertImportedRoot(); assertAccess(); };
      if (!await ledger.transferFile(source, target, ledger, guard)) {
        // The ordinary asset importer publishes via link too; for a private
        // assembly without asset hardlinks use the same exclusive copy as delivery.
        await copyScopedSelectedSource(source, target, file => { guard(); ledger.assertFile(file); }, guard, {
          expectedSha256: sha256, onOwnedFile: ledger.trackFile.bind(ledger), onUnverifiedFile: ledger.forgetFile.bind(ledger),
        });
      }
      return true;
    } }),
    ...(allowInvalidMedia ? { inspectionService: new MediaInspectionService(true) } : {}),
    ...(assertOwned ? { fileSystem: new AssetImportFileSystemService({}, {
      write: () => { assertImportedRoot(); assertInputs(); assertAccess(); }, cleanup: assertImportedRoot,
      ...(ledger ? { trackFile: ledger.trackFile.bind(ledger), assertFile: ledger.assertFile.bind(ledger) } : {}),
    }) } : {}),
    getCurrentProjectSnapshot: r => { if (assertOwned) { assertImportedRoot(); assertInputs(); assertAccess(); } return r === created.projectRoot ? active : null; },
  });
  // Import each generated file only once. Map back by exact retained path,
  // not by the order in which the user sees separate shot/dialogue identities.
  const uniqueRecordings = [...new Set(recordings)];
  const ingest = async (paths: string[], required: number) => {
    const ids: Array<string | undefined> = [];
    const imports: { sourceName: string; status: string; code: string | null }[] = [];
    for (let i = 0; i < paths.length; i += 100) {
      assertImportedRoot(); assertInputs(); assertAccess();
      const candidates = paths.slice(i, i + 100).map(sourcePath => ({
        sourcePath, declaredMimeType: declaredMimeTypeForAssetPath(sourcePath) ?? 'application/octet-stream',
        ...(stagedVersions.has(sourcePath) ? { expectedSourceVersion: stagedVersions.get(sourcePath) } : {}),
      }));
      const batch = await importer.importCandidates({ projectRoot: created.projectRoot,
        project: active.project, baseRevision: active.revision, candidates }, undefined, assertOwned ? 1 : undefined).catch(error => {
        assertAccess();
        throw new Error('无法导入已准备的素材。', { cause: error });
      });
      assertImportedRoot(); assertAccess();
      if (batch.results.length !== candidates.length) throw Error('素材导入回执缺少对应输入。');
      for (const [index, result] of batch.results.entries()) {
        if (result.inputIndex !== undefined && result.inputIndex !== index) throw Error('素材导入回执与对应输入不匹配。');
        const id = result.asset?.id ?? result.duplicateOfAssetId;
        // A formally inspected bad file can remain a named gap in an editable
        // draft. Never downgrade a changed source, denied access, failed copy,
        // save failure or unknown ownership to an ordinary missing asset.
        if (!id && (!allowInvalidMedia || i + index < required || result.status !== 'rejected' ||
            !['ASSET_IMPORT_INVALID_CONTENT', 'ASSET_IMPORT_DECLARED_TYPE_MISMATCH', 'ASSET_IMPORT_UNSUPPORTED_TYPE'].includes(result.code ?? '')))
          throw Error('无法导入 ' + result.sourceName);
        ids.push(id ?? undefined);
        imports.push({ sourceName: result.sourceName, status: result.status, code: result.code });
      }
    }
    // A large import may exhaust the shared preview probe budget. Finish measuring
    // those remaining clips before scheduling any dialogue or music.
    for (const asset of active.project.assets) {
      if (asset.kind === 'audio' && !asset.durationMs) {
        assertImportedRoot(); assertAccess();
        const timing = await audioProbe.probeAudioFile(path.join(created.projectRoot, asset.relativePath), AbortSignal.timeout(30000));
        assertAccess();
        asset.durationMs = Math.floor(timing.durationSeconds * 1000);
      }
    }
    return { ids, imports };
  };
  const { ids, imports } = await ingest([...uniqueRecordings, ...staged], uniqueRecordings.length);
  const ingestVoices = async (generated: Awaited<ReturnType<typeof prepareLocalVoices>>) => {
    const inputs = [...new Set(generated.ready.map(row => row.file))];
    for (const [file, version] of generated.versions) {
      stagedVersions.set(file, version);
      preparedSources.set(file, file);
    }
    const priorCount = active.project.assets.length;
    const result = await ingest(inputs, inputs.length);
    const byPath = new Map(inputs.map((file, index) => [file, result.ids[index]!]));
    return { voices: generated.ready.map(row => byPath.get(row.file)!), added: active.project.assets.slice(priorCount) };
  };
  const media = new Map(Object.keys(sheet.media).flatMap((key, i) => {
    const id = ids[i + uniqueRecordings.length];
    return id ? [[key, id] as const] : [];
  }));
  const voiceIds = new Map(uniqueRecordings.map((file, index) => [file, ids[index]!]));
  const voices = recordings.map(file => voiceIds.get(file)!);
  return { projectRoot: created.projectRoot, project: active.project, voices, media, ingestVoices, imports: imports.slice(uniqueRecordings.length), assertImportedRoot };
}

export class EpisodeProductionService {
  private activeExecution?: Promise<void>;
  get pendingExecution() { return this.activeExecution; }

  private jobs = new Map<string, { sources?: readonly string[]; hash: string; progress: Progress; compile?: boolean; cancel?: boolean; controller?: AbortController; scope?: CompileScope }>();
  constructor(private readonly services: Services) {}

  private compileAdmission = new ProjectOperationCoordinator();
  private pendingCompile?: { operationId: string; confirmed: boolean };

  /** A job is not a standing grant to its original sources. Never disclose a
   * preview candidate to a later status reader after access was withdrawn. */
  private visibleProgress(job: { progress: Progress; sources?: readonly string[] }, access: Access): Progress {
    const progress = { ...job.progress };
    if (!progress.actorPreviews) return progress;
    try {
      if (!job.sources) throw new EpisodeAccessDenied(4);
      for (const file of job.sources) {
        assertLexicalEpisodeSource(access, file);
        if (!access.canOperate(file, 4)) throw new EpisodeAccessDenied(4);
      }
    } catch { delete progress.actorPreviews; }
    return progress;
  }

  run(request: EpisodeProductionRequest, access: Access) {
    // One native production owner: a legacy submit must not start while a
    // compile request is acquiring its durable operation identity.
    if (request.action.kind === 'submit' && this.pendingCompile) return { status: 'busy' };
    return this.runJob(request, access);
  }

  async runLegacy(request: EpisodeProductionRequest, access: Access, recovery: EpisodeCompileRecoveryStore) {
    if (request.action.kind !== 'submit') return this.run(request, access);
    const { action, operationId } = request;
    const hash = createHash('sha256').update(JSON.stringify(action)).digest('hex');
    const conflict = { status: 'conflict', message: '此编号已用于另一份制作单。' };
    if (this.pendingCompile) {
      // Do not queue behind the active reservation or try to read its locked key.
      // Other durable IDs can still prove a conflict without admitting a new job.
      const live = this.jobs.get(operationId);
      if (live && (live.compile || live.hash !== hash)) return conflict;
      if (operationId === this.pendingCompile.operationId) {
        if (this.pendingCompile.confirmed) return conflict;
      } else {
        const prior = await recovery.read(operationId).catch(() => null);
        if (prior && (prior.kind !== 'legacy' || prior.hash !== hash)) return conflict;
      }
      return { status: 'busy' };
    }
    return this.compileAdmission.runExclusive('episode.compile', async () => {
      const live = this.jobs.get(operationId);
      if (live && (live.compile || live.hash !== hash)) return conflict;
      if (live?.progress.status === 'running') return this.visibleProgress(live, access);
      let checkpoint;
      try { checkpoint = await recovery.read(operationId); }
      catch { return { status: 'failed', message: '原制作单身份无法核对，请勿重复提交。' }; }
      if (checkpoint && (checkpoint.kind !== 'legacy' || checkpoint.hash !== hash)) return conflict;
      if ([...this.jobs.values()].some(item => item.progress.status === 'running')) return { status: 'busy' };
      try {
        const destination = legacyDestination(action, access);
        if (checkpoint && checkpoint.destination !== destination) return conflict;
        const exists = destinationExists(destination);
        // An old accepted operation without a proved pre-publication failure
        // may only reconcile its exact original output, never build it anew.
        const replayOnly = exists || !!checkpoint && (!!checkpoint.projectId || !checkpoint.legacyRetryable);
        if (replayOnly && !exists) return { status: 'unknown', operationId, message: '原制作单结果待核对，不会自动重新建工程。' };
        if (!checkpoint) {
          await recovery.reserve({ version: 1, operationId, hash, destination, kind: 'legacy' });
        } else if (checkpoint.legacyRetryable && (replayOnly || !checkpoint.actorDrafts?.length)) {
          // A recovered cast is still pre-publication even on repeated
          // interruptions. Its retry is consumed by beforeDelivery instead.
          await recovery.setLegacyRetryable(operationId, hash, destination, false);
        }
        try {
          if (legacyDestination(action, access) !== destination) throw new OwnedDirectoryChangedError();
        } catch (error) {
          // Reservation (or retry consumption) succeeded but nothing was dispatched.
          // Never open an earlier or uncertain publication for a new attempt.
          if (!replayOnly && !checkpoint?.projectId)
            await recovery.setLegacyRetryable(operationId, hash, destination, true);
          throw error;
        }
        return this.runJob(request, access, undefined, recovery, {
          // A durable cast is evidence of pre-publication progress only
          // until the final output may be created. Revoke it before dispatch.
          retainActors: records => recovery.setLegacyRetryable(operationId, hash, destination, true, records),
          beforeDelivery: () => recovery.setLegacyRetryable(operationId, hash, destination, false),
          destination, replayOnly, partialEpisode: checkpoint?.partialEpisode, actorDrafts: checkpoint?.actorDrafts, observedExisting: exists, operationId, projectId: checkpoint?.projectId,
          bindProject: projectId => recovery.bindProject(operationId, hash, destination, projectId, 'legacy'),
        });
      } catch (error) {
        const progress: Progress = { status: 'failed', phase: error instanceof EpisodeAccessDenied ? '权限暂停' : '准备',
          message: error instanceof EpisodeAccessDenied ? error.message : '原制作单身份无法核对，请勿重复提交。' };
        // Preserve the original legacy status/query behaviour even for a
        // denied admission, but do not reserve an unauthorized destination.
        if (!live || live.progress.status !== 'completed') this.jobs.set(operationId, { hash, progress, compile: false });
        return { ...progress };
      }
    });
  }

  async runCompile(request: EpisodeCompileCreateRequest, access: Access, recovery: EpisodeCompileRecoveryStore) {
    // Control of an already-admitted task belongs to its live job, not the
    // durable admission queue. In particular an unrelated slow result read
    // must not delay a permitted cancellation past the publication boundary.
    const live = this.jobs.get(request.operationId);
    if (request.action.kind !== 'submit' && live && live.progress.status !== 'completed')
      return this.runJob(request, access, undefined, recovery);
    return this.compileAdmission.runExclusive('episode.compile', async () => {
      const { operationId, action } = request;
      const job = this.jobs.get(operationId);
      if (job && !job.compile) return { status: 'conflict', message: '此编号已用于另一份制作单。' };
      // Let the existing live owner handle cancellation, running status and
      // known rollback. A completed query or resubmit checks the durable result.
      if (job && job.progress.status !== 'completed') return this.runJob(request, access, undefined, recovery);
      const hash = action.kind === 'submit' ? createHash('sha256').update(JSON.stringify(action)).digest('hex') : undefined;
      // Hold before the awaited lookup, not merely before publication. A
      // same-ID legacy job could enter and even settle behind a stale capture.
      const exclusiveAdmission = action.kind === 'submit';
      if (exclusiveAdmission) this.pendingCompile = { operationId, confirmed: false };
      let undispatched: Progress | undefined;
      try {
        const checkpoint = await recovery.read(operationId);
        if (checkpoint) {
          if (checkpoint.kind === 'legacy') return { status: 'conflict', message: '此编号已用于另一份制作单。' };
          if (this.pendingCompile) this.pendingCompile.confirmed = true;
          assertReadDestination(access, checkpoint.destination, checkpoint.projectId);
          if (hash && checkpoint.hash !== hash) return { status: 'conflict', message: '此编号已用于另一份制作单。' };
          if (action.kind === 'cancel' && !access.canOperateLexical(checkpoint.destination, 5, undefined, true)) throw new EpisodeAccessDenied(5);
          // If the live owner still has the original root pin, retain it.
          job?.scope?.assertCurrent();
          // A corrected submission may have since used the same target name.
          // Its project has no bearing on this operation's final rejection.
          if (checkpoint.rejected && !checkpoint.projectId && !checkpoint.cancelled)
            return { status: 'failed', phase: '排镜', operationId, message: strictRejection, ...checkpoint.rejected,
              ...(action.kind === 'cancel' && { cancelAccepted: false }) };
          if (!destinationExists(checkpoint.destination)) {
            if (checkpoint.cancelled) return { status: 'cancelled', phase: '已取消', operationId,
              ...(action.kind === 'cancel' && { cancelAccepted: false }) };
            return { status: 'unknown', operationId, message: '原制作单结果待核对，不会自动重新建工程。' };
          }
          const { progress, assertCurrent } = await recoverCompile(checkpoint.destination, checkpoint.hash, operationId, access, checkpoint.projectId);
          if (!checkpoint.projectId) {
            assertCurrent();
            await recovery.bindProject(operationId, checkpoint.hash, checkpoint.destination, progress.projectId!);
          }
          assertCurrent();
          if (job?.progress.cleanupPending) progress.cleanupPending = true;
          return action.kind === 'cancel' ? { ...progress, cancelAccepted: false } : progress;
        }
        if (job || action.kind !== 'submit' || hash === undefined) return { status: 'unknown', operationId };
        if ([...this.jobs.values()].some(item => item.progress.status === 'running')) return { status: 'busy' };
        const { destination, assertOriginal } = originalDestination(action, access);
        assertOriginal();
        const record = { version: 1 as const, operationId, hash, destination };
        if (destinationExists(destination)) {
          // Exact legacy receipt first. Do not enrol an unrelated directory or
          // reserve a different name on the basis of unverified prior content.
          const { progress, assertCurrent } = await recoverCompile(destination, hash, operationId, access);
          assertOriginal(); assertCurrent();
          await recovery.reserve({ ...record, projectId: progress.projectId });
          assertOriginal(); assertCurrent();
          return progress;
        }
        const scope = pinCompileScope(action, access);
        if (pathKey(scope.destination) !== pathKey(destination)) throw new OwnedDirectoryChangedError();
        assertOriginal(); scope.assertCurrent();
        // Exclusive durable admission settles operation identity before any
        // local writes. A lost reply or restart cannot dispatch another name.
        await recovery.reserve(record);
        // This live owner knows nothing was dispatched yet. If permission or
        // identity changes here, retain the same scope/hash for an explicit
        // retry after restoration. A restarted process has no such witness.
        undispatched = { status: 'failed', phase: '准备', operationId };
        this.jobs.set(operationId, { hash, progress: undispatched, compile: true, cancel: false, scope });
        scope.assertGrant(access, 4); scope.assertGrant(access, 5); assertOriginal(); scope.assertCurrent();
        return this.runJob(request, access, scope, recovery);
      } catch (error) {
        const cause = error instanceof SelectedSourceAccessDenied ? error.cause : error;
        const message = cause instanceof EpisodeAccessDenied || error instanceof EpisodeCompileRejected
          ? (cause as Error).message : '原制作单身份或结果无法核对，不会自动重新建工程。';
        if (undispatched) Object.assign(undispatched, { phase: cause instanceof EpisodeAccessDenied ? '权限暂停' : '准备', message });
        return undispatched ? { ...undispatched } : { status: 'failed', operationId, message };
      } finally {
        if (exclusiveAdmission) this.pendingCompile = undefined;
      }
    });
  }

  private runJob(request: EpisodeProductionRequest | EpisodeCompileCreateRequest, access: Access, preparedScope?: CompileScope, recovery?: EpisodeCompileRecoveryStore, legacy?: LegacyAdmission) {
    const { operationId, action } = request;
    const compile = request.name === 'episode.compile';
    const job = this.jobs.get(operationId);
    if (job && !!job.compile !== compile) return { status: 'conflict', message: '此编号已用于另一份制作单。' };
    if (compile && job?.scope) {
      try {
        // Cancel also returns the current receipt, including rejected preparation data.
        if (action.kind === 'cancel') job.scope.assertGrant(access, 5);
        job.scope.assertGrant(access, 4);
        if (job.progress.preparedMedia) job.scope.assertParent();
        else job.scope.assertCurrent();
      }
      catch (error) { return error instanceof EpisodeAccessDenied ? { status: 'failed', message: error.message } :
        { status: 'failed', message: new OwnedDirectoryChangedError().message, cleanupPending: true, scopeDenied: true }; }
    }
    if (action.kind === 'cancel') {
      const accepted = job?.progress.status === 'running' && job.progress.phase !== '交付' && job.progress.phase !== '保存缺项回执';
      if (accepted && job) { job.cancel = true; job.controller?.abort(); }
      return job ? { ...this.visibleProgress(job, access), cancelAccepted: accepted } : { status: 'unknown' };
    }
    if (action.kind !== 'submit') return job ? this.visibleProgress(job, access) : { status: 'unknown' };
    const hash = createHash('sha256').update(JSON.stringify(action)).digest('hex');
    if (job && job.hash !== hash) return { status: 'conflict', message: '此编号已用于另一份制作单。' };
    if (job?.progress.status === 'running') return this.visibleProgress(job, access);
    if (compile && job?.progress.cleanupPending && job.progress.status !== 'completed')
      return { status: 'failed', cleanupPending: true, message: '本次操作有未核实残留，请先核对原操作。' };
    if (compile && (job?.progress.status === 'cancelled' || job?.progress.preparedMedia)) return job.progress;
    if ([...this.jobs.values()].some(item => item.progress.status === 'running')) return { status: 'busy' };
    const progress: Progress = { status: 'running', phase: '准备', ...(compile ? { operationId } : {}) };
    let scope: CompileScope | undefined;
    if (request.name === 'episode.compile' && request.action.kind === 'submit') {
      try { scope = job?.scope ?? preparedScope ?? pinCompileScope(request.action, access); scope.assertGrant(access, 4); scope.assertGrant(access, 5); scope.assertCurrent(); }
      catch (error) { return { status: 'failed', message: error instanceof EpisodeAccessDenied ? error.message : new OwnedDirectoryChangedError().message }; }
    }
    const sources = request.name === 'episode.produce' && request.action.kind === 'submit'
      ? [request.action.sheet.faceLibraryPath, ...Object.values(request.action.sheet.media),
        ...request.action.sheet.cast.flatMap(row => [row.sourcePath, ...(row.extraFaceLibraryPath ? [row.extraFaceLibraryPath] : [])])]
      : undefined;
    const admitted = { sources, hash, progress, compile, cancel: false, scope, controller: new AbortController() };
    this.jobs.set(operationId, admitted);
    const execute = request.name === 'episode.compile' && request.action.kind === 'submit'
      ? this.compileMixed(request.action, hash, operationId, progress, access, scope!, admitted.controller.signal, recovery!)
      : this.produce(action as Submission, hash, progress, access, legacy);
    const settled = execute.catch(async (error: unknown) => {
      if (error instanceof StrictCompileRejected && scope && recovery && !progress.cleanupPending) {
        if (admitted.cancel) error = new EpisodeCancelled();
        else {
          progress.phase = '保存缺项回执';
          try {
            scope.assertCurrent();
            scope.assertGrant(access, 5);
            if (!destinationExists(scope.destination)) {
              await recovery.retainRejected(operationId, hash, scope.destination, error.result);
              progress.preparedMedia = error.result.preparedMedia;
            }
          } catch {
            progress.message = '严格制作单未发布，准备记录未确认，重启后请先核对原任务。';
          }
          progress.phase = '排镜';
        }
      }
      const denial = error instanceof SelectedSourceAccessDenied || error instanceof AtomicWriteCommitRejectedError ? error.cause : error;
      if (legacy && recovery && !legacy.replayOnly && !legacy.observedExisting && progress.phase !== '交付') {
        // Only the live owner knows execution failed before publication. A
        // crash, a previous output, or an uncertain publication stays closed.
        try {
          if (!destinationExists(legacy.destination))
            await recovery.setLegacyRetryable(operationId, hash, legacy.destination, true, legacy.actorDrafts, legacy.partialEpisode);
        } catch { /* The durable admission remains non-retryable. */ }
      }
      if (denial instanceof EpisodeCancelled) {
        // Only the live owner can distinguish a clean cancellation from a lost publication.
        if (compile && scope && recovery && !progress.cleanupPending && progress.phase !== '交付') {
          try {
            scope.assertCurrent();
            if (!destinationExists(scope.destination)) await recovery.markCancelled(operationId, hash, scope.destination);
          } catch { progress.message = '未能保存取消结果，重开后请核对原任务。'; }
        }
        progress.status = 'cancelled'; progress.phase = '已取消'; return;
      }
      if (compile && denial instanceof OwnedDirectoryChangedError) { progress.cleanupPending = true; progress.message = denial.message; }
      progress.status = 'failed';
      if (denial instanceof EpisodeAccessDenied) {
        progress.phase = '权限暂停';
        progress.message = denial.message;
      } else if (compile && !progress.cleanupPending) progress.message ??= error instanceof EpisodeCompileRejected ? error.message :
        error instanceof SelectedSourceChangedError ? '所选素材已变化或无法读取。' : '本地制作未完成，请核对素材和原操作。';
      else if (!compile) progress.message = error instanceof Error ? error.message.slice(0, 700) : '整集制作失败';
    }).finally(() => {
      if (this.activeExecution === settled) this.activeExecution = undefined;
    });
    this.activeExecution = settled;
    return this.visibleProgress(admitted, access);
  }

  private async compileMixed(action: CompileSubmission, hash: string, operationId: string, progress: Progress, access: Access, scope: CompileScope, cancellation: AbortSignal, recovery: EpisodeCompileRecoveryStore) {
    const cancelled = () => cancellation.aborted;
    const { name, sheet, media, recordings } = action;
    const { parent, destination: dest } = scope;
    const reservation: { assertStaging?: () => void } = {};
    const assertOwned = () => { scope.assertParent(); reservation.assertStaging?.(); };
    const confirmedSources = new Set<string>();
    const reuse = action.reusePreparationOperationId ? await recovery.read(action.reusePreparationOperationId) : undefined;
    if (action.reusePreparationOperationId && (!reuse?.rejected || reuse.kind === 'legacy' || reuse.cancelled || reuse.projectId))
      throw new EpisodeCompileRejected('找不到可复用的严格单准备回执。');
    const reused = new Set<string>();
    const assertAccess = () => {
      assertOwned();
      if (cancelled()) throw new EpisodeCancelled();
      if (reuse) assertReadDestination(access, reuse.destination);
      scope.assertGrant(access, 4); scope.assertGrant(access, 5); scope.assertCurrent();
      assertCompileSources(access, [...Object.values(media), ...confirmedSources]);
    };
    const assertSource = (source: string, lexicalOnly: boolean) => {
      assertAccess();
      if (lexicalOnly) assertLexicalEpisodeSource(access, source);
      else if (!access.canOperate(source, 4)) throw new EpisodeAccessDenied(4);
      if (!lexicalOnly) confirmedSources.add(source);
    };
    assertAccess();
    const receiptPath = path.join(dest, 'episode-receipt.json');
    assertAccess();
    const staging = mkdtempSync(path.join(parent, '.episode-'));
    reservation.assertStaging = pinOwnedDirectory(staging);
    const stageLedger = new OwnedTreeLedger(staging);
    const publicationLedger = new OwnedTreeLedger(dest);
    stageLedger.trackDirectory(staging, reservation.assertStaging);
    let completed: Partial<Progress> | undefined;
    try {
      assertAccess();
      progress.phase = '导入和测量';
      const preparationStart = performance.now();
      let analysisMs = 0;
      const analyzed = new Map<string, Promise<ReturnType<typeof dialogueEnergy>>>();
      const probe = this.services.audioProbe;
      const isControlError = (error: unknown) =>
        error instanceof EpisodeCancelled ||
        error instanceof EpisodeAccessDenied ||
        error instanceof SelectedSourceChangedError ||
        error instanceof SelectedSourceAccessDenied ||
        error instanceof OwnedDirectoryChangedError;
      const analyze = async (
        file: string,
        digest: string,
        durationMs: number,
        slice?: DialogueEnergySliceOptions,
      ): Promise<ReturnType<typeof dialogueEnergy>> => {
        if (!probe.prepareDialogueAudio || durationMs <= 0 || durationMs > 120_000) return [];
        const analysisKey = dialogueAnalysisCacheKey({ sha256: digest, durationMs, ...slice });
        const existing = analyzed.get(analysisKey);
        if (existing) return existing;
        const prepare = probe.prepareDialogueAudio.bind(probe);
        const task = (async () => {
          const start = performance.now();
          const guard = () => { assertAccess(); stageLedger.assertFile(file); };
          const version = await verifyScopedSelectedSourceDigest(file, guard, digest);
          if (!version.matches) throw new SelectedSourceChangedError();
          let preparedAudio: Awaited<ReturnType<NonNullable<typeof probe.prepareDialogueAudio>>> | null;
          try {
            preparedAudio = await prepare(
              file,
              digest,
              version.assertCurrentSync,
              AbortSignal.timeout(30_000),
              { durationMs, ...slice },
            );
          } catch (error) {
            if (isControlError(error)) throw error;
            // Isolate single-line audio analysis failure without affecting other lines or re-synthesizing.
            preparedAudio = null;
          }
          version.assertCurrentSync();
          const levels = !preparedAudio
            ? []
            : 'levels' in preparedAudio
              ? preparedAudio.levels
              : dialogueEnergy(preparedAudio, durationMs, slice);
          analysisMs += performance.now() - start;
          return levels;
        })();
        analyzed.set(analysisKey, task);
        return task;
      };
      const ingestStart = performance.now();
      const prepared = await importMedia(staging, { name, media }, [], this.services.audioProbe, assertAccess, assertSource, {
        assertOwned, ledger: stageLedger, allowInvalidMedia: true,
        knownAudioDurationMs: sha256 => {
          const duration = reuse?.rejected?.preparedMedia.find(item => item.kind === 'audio' && item.sha256 === sha256)?.durationMs;
          if (duration) reused.add(sha256);
          return duration;
        },
      });
      assertAccess();
      let ingestMs = Math.round(performance.now() - ingestStart);
      const cast = action.castSource && await prepareEpisodeCast(action.castSource, sheet, prepared, stageLedger,
        file => {
          assertAccess();
          if (file && !access.canOperateLexical(file, 4)) throw new EpisodeAccessDenied(4);
        }, assertSource, MAX_EPISODE_REUSE_JSON_BYTES);
      if (cast) prepared.project = cast.project;
      const script = sheet.shots.map(row => row.script).join('\n---\n');
      // Share the default syntax of this exact script only. Each stage still
      // resolves its own actor aliases and checks the authorized literal lines.
      const syntax = parseScriptSceneInput(script);
      const preparedSyntax = (raw: string) => raw === script ? syntax : parseScriptSceneInput(raw);
      const parsed = parseScriptPerformanceScenes(syntax, prepared.project.characters);
      const ordinals = new Set(parsed.dialogues.map(row => row.ordinal));
      const failedMedia = Object.keys(media).flatMap((key, index) => {
        const result = prepared.imports[index]!;
        return result.status === 'rejected' ? [{ key, sourceName: result.sourceName, code: result.code! }] : [];
      });
      const audio: Record<number, string | null> = Object.fromEntries([...ordinals].map(ordinal => [ordinal, null]));
      for (const [ordinal, key] of Object.entries(recordings)) {
        const asset = prepared.project.assets.find(asset => asset.id === prepared.media.get(key));
        if (!ordinals.has(Number(ordinal))) throw new EpisodeCompileRejected('录音绑定不匹配有效对白或实测音长。');
        if (!asset && failedMedia.some(item => item.key === key)) continue;
        if (asset?.kind !== 'audio' || !asset.durationMs) throw new EpisodeCompileRejected('录音绑定不匹配有效对白或实测音长。');
        audio[Number(ordinal)] = asset.id;
      }
      const bound = bindPreparedMedia(cast?.sheet ?? sheet, prepared);
      // Each callback owns just its completed lines; only the final verified
      // import can turn temporary audio references into publishable IDs.
      const streamed = action.voiceBatch ? stageEpisodeVoices(prepared.project, bound, audio, preparedSyntax) : undefined;
      let assemblyMs = 0;
      const generated = action.voiceBatch ? await prepareLocalVoices(action, preparedSyntax, staging, this.services.productionCache,
        cacheOwner(dest, operationId), assertAccess, stageLedger, async (file, digest, durationMs, ready) => {
          await analyze(file, digest, durationMs);
          assertAccess();
          const started = performance.now();
          streamed!.accept(ready, digest, durationMs);
          assemblyMs += performance.now() - started;
        }) : undefined;
      if (generated) {
        assertAccess();
        const started = performance.now();
        const result = await prepared.ingestVoices(generated);
        assertAccess();
        prepared.voices = result.voices;
        prepared.project = { ...prepared.project, assets: [...prepared.project.assets, ...result.added] };
        generated.ready.forEach(({ ordinal }, index) => { audio[ordinal] = prepared.voices[index]!; });
        ingestMs += Math.round(performance.now() - started);
      }
      const levels: Record<number, ReturnType<typeof dialogueEnergy>> = {};
      const pendingMouthAnalysis: number[] = [];
      let batchFfmpegSpawns = 0;
      let batchTempBytesWritten = 0;
      const pendingBatch: Array<{
        ordinal: number;
        file: string;
        sha256: string;
        durationMs: number;
        analysisKey: string;
      }> = [];
      for (const [ordinalKey, assetId] of Object.entries(audio)) {
        if (!assetId) continue;
        const ordinal = Number(ordinalKey);
        const asset = prepared.project.assets.find(item => item.id === assetId);
        if (asset?.kind !== 'audio' || !asset.durationMs || !asset.sha256) continue;
        if (asset.durationMs <= 0 || asset.durationMs > 120_000) continue;
        const analysisKey = dialogueAnalysisCacheKey({ sha256: asset.sha256, durationMs: asset.durationMs });
        const already = analyzed.get(analysisKey);
        if (already) {
          const samples = await already;
          if (samples.length) levels[ordinal] = samples;
          else pendingMouthAnalysis.push(ordinal);
        } else {
          pendingBatch.push({
            ordinal,
            file: path.join(prepared.projectRoot, asset.relativePath),
            sha256: asset.sha256,
            durationMs: asset.durationMs,
            analysisKey,
          });
        }
      }
      if (pendingBatch.length > 0 && probe.prepareDialogueAudioBatch) {
        const start = performance.now();
        const verifiedVersions = new Map<string, Awaited<ReturnType<typeof verifyScopedSelectedSourceDigest>>>();
        for (const item of pendingBatch) {
          if (verifiedVersions.has(item.file)) continue;
          const guard = () => { assertAccess(); stageLedger.assertFile(item.file); };
          const version = await verifyScopedSelectedSourceDigest(item.file, guard, item.sha256);
          if (!version.matches) throw new SelectedSourceChangedError();
          verifiedVersions.set(item.file, version);
        }
        const batchTimeout = AbortSignal.timeout(Math.max(30_000, pendingBatch.length * 1_000));
        const batchSignal = AbortSignal.any([cancellation, batchTimeout]);
        try {
          const batchResult = await probe.prepareDialogueAudioBatch(
            pendingBatch.map((item) => ({
              id: String(item.ordinal),
              sourcePath: item.file,
              sha256: item.sha256,
              expectedDurationMs: item.durationMs,
              options: { durationMs: item.durationMs },
              assertCurrent: () => {
                if (cancelled()) {
                  throw new EpisodeCancelled();
                }
                verifiedVersions.get(item.file)!.assertCurrentSync();
              },
            })),
            batchSignal,
          );
          batchFfmpegSpawns += batchResult.ffmpegSpawns;
          batchTempBytesWritten += batchResult.tempBytesWritten;
          for (const item of pendingBatch) {
            verifiedVersions.get(item.file)!.assertCurrentSync();
            const entry = batchResult.results.get(String(item.ordinal));
            if (!entry?.levels.length) pendingMouthAnalysis.push(item.ordinal);
            const samples = entry && path.extname(item.file).toLowerCase() === '.mp3'
              ? completeVerifiedMp3Levels(entry.levels, entry.durationMs, item.durationMs) : entry?.levels ?? [];
            if (!analyzed.has(item.analysisKey)) {
              analyzed.set(item.analysisKey, Promise.resolve(samples));
            }
            if (samples.length) levels[item.ordinal] = samples;
          }
        } catch (error) {
          if (isControlError(error)) throw error;
          if (cancelled()) throw new EpisodeCancelled();
          // Keep the recordings playable and identify the lines that still need analysis.
          pendingMouthAnalysis.push(...pendingBatch.map(item => item.ordinal));
          for (const item of pendingBatch) {
            if (!analyzed.has(item.analysisKey)) {
              analyzed.set(item.analysisKey, Promise.resolve([]));
            }
          }
        }
        analysisMs += performance.now() - start;
      } else {
        for (const item of pendingBatch) {
          const samples = await analyze(item.file, item.sha256, item.durationMs);
          if (samples.length) levels[item.ordinal] = samples;
          else pendingMouthAnalysis.push(item.ordinal);
        }
      }
      progress.phase = '排镜';
      // Reserve the extra phonetic pass for explicitly requested multi-pose shots.
      const acoustic: Record<number, Awaited<ReturnType<typeof analyzeMouthPosePcm>>> = {};
      const acousticByRecording = new Map<string, typeof acoustic[number]>();
      if (probe.decodeMouthPosePcm) for (const [index, block] of parsed.blocks.entries()) {
        const direction = bound.shots[index]?.performance;
        if (direction?.mouthMode !== 'acoustic' || direction.mode === 'protected' || direction.mode === 'thought') continue;
        for (const { ordinal } of block.dialogues) {
          const asset = prepared.project.assets.find(item => item.id === audio[ordinal]);
          if (asset?.kind !== 'audio' || !asset.sha256 || !asset.durationMs || asset.durationMs > 120_000 || !levels[ordinal]?.length) continue;
          const file = path.join(prepared.projectRoot, asset.relativePath);
          const started = performance.now();
          const guard = () => { assertAccess(); stageLedger.assertFile(file); };
          const key = dialogueAnalysisCacheKey({ sha256: asset.sha256, durationMs: asset.durationMs });
          const previous = acousticByRecording.get(key);
          // Bind every occurrence to its own verified file even when another
          // dialogue has already paid for the exact full-length acoustic pass.
          guard();
          const cap = 8 * 1024 ** 2;
          const inMemory = !previous && probe.decodeMouthPosePcmFromWavBytes && asset.mimeType === 'audio/wav' &&
            lstatSync(file).size <= cap;
          const version = inMemory ? await readScopedSelectedSourceBytes(file, guard, cap) :
            await verifyScopedSelectedSourceDigest(file, guard, asset.sha256);
          if ('bytes' in version ? createHash('sha256').update(version.bytes).digest('hex') !== asset.sha256 : !version.matches)
            throw new SelectedSourceChangedError();
          version.assertCurrentSync();
          if (previous) {
            acoustic[ordinal] = previous;
            analysisMs += performance.now() - started;
            continue;
          }
          const signal = AbortSignal.any([cancellation, AbortSignal.timeout(20_000)]);
          let dir: string | undefined;
          try {
            let pcm = 'bytes' in version ? await probe.decodeMouthPosePcmFromWavBytes!(version.bytes, 0, asset.durationMs, signal) : null;
            if (!pcm) {
              dir = await mkdtemp(path.join(tmpdir(), 'panda-mouth-'));
              const out = path.join(dir, 'voice.s16le');
              version.assertCurrentSync();
              await probe.decodeMouthPosePcm(file, out, 0, asset.durationMs, signal);
              pcm = await readFile(out, { signal });
            }
            if (pcm.length) {
              const segments = await analyzeMouthPosePcm(pcm, asset.durationMs, signal, 'acoustic');
              acoustic[ordinal] = segments;
              if (segments.length) acousticByRecording.set(key, segments);
            }
          } catch (error) {
            if (cancelled()) throw new EpisodeCancelled();
            if (isControlError(error)) throw error;
            // The verified energy pass remains available.
          } finally {
            if (dir) {
              await rm(path.join(dir, 'voice.s16le'), { force: true });
              await rm(dir, { recursive: true, force: true });
            }
            analysisMs += performance.now() - started;
          }
          version.assertCurrentSync();
        }
      }
      const plan = planMixedEpisodeSheet(prepared.project, bound, audio, levels, streamed, prepared.media, acoustic, preparedSyntax);
      const creation = plan.creation;
      if (!creation?.project || !creation.project.shots.length) throw new EpisodeCompileRejected('制作单无法生成合法镜头。');
      if (plan.receipt.shots.some(row => row.materialAuthorization.some(item => item.authorization === 'restricted'))) throw new EpisodeCompileRejected('制作单包含受限素材。');
      const missingRecordings = [...ordinals].filter(ordinal => !audio[ordinal]);
      const missingAudio = missingRecordings.length > 0;
      for (const [ordinal, assetId] of Object.entries(audio)) {
        if (!assetId) continue;
        const row = creation.dialogues.find(row => row.ordinal === Number(ordinal));
        // An unplaced speaker leaves a gap, not a clip to bind. Keep the recording
        // available for correction, while verifying every actual binding below.
        if (row && row.status !== 'scheduled' && !row.audioClipId) continue;
        const clip = creation.project.shots.find(shot => shot.id === row?.shotId)?.audioClips.find(clip => clip.id === row?.audioClipId);
        if (clip?.assetId !== assetId) throw new EpisodeCompileRejected('指定录音未能绑定到正式对白。');
      }
      for (const line of plan.receipt.pendingMouthAnalysis ?? []) {
        if (line.ordinal !== undefined && !pendingMouthAnalysis.includes(line.ordinal)) pendingMouthAnalysis.push(line.ordinal);
      }
      const complete = plan.receipt.complete && !missingAudio && !failedMedia.length;
      const sourceCandidates = (ids?: readonly string[]) => {
        if (!ids || !cast) return {};
        const sourceActionIds = ids.flatMap(id => cast.sourceActionIds.get(id) ?? []);
        return sourceActionIds.length ? { sourceActionIds } : {};
      };
      const requirements = plan.receipt.shots.flatMap(row => row.requirements.flatMap(item =>
        item.message && (item.status === 'conflict' || item.status === 'unsupported')
          ? [{ shotKey: row.key, key: item.key, message: item.message, ...sourceCandidates(item.candidates) }] : []));
      const shotIssues = plan.receipt.shots.flatMap(row => (row.missingOrConflicts ?? [])
        .filter(issue => issue.severity === 'error').map(issue => ({ shotKey: row.key, message: issue.message })));
      if (!complete || pendingMouthAnalysis.length) progress.gaps = { missingRecordings, ...(pendingMouthAnalysis.length && { pendingMouthAnalysis }), ...(requirements.length && { requirements }),
        ...(shotIssues.length && { shotIssues }), ...(failedMedia.length && { failedMedia }),
        ...(plan.receipt.authorization.length && { unverifiedAuthorizationRefs: plan.receipt.authorization.map((_, index) => index + 1) }),
        ...(plan.receipt.deliveryChecks.length && { pendingDeliveryChecks: plan.receipt.deliveryChecks.map((_, index) => index + 1) }),
        shotKeys: plan.receipt.catalogSummary.blockedShotKeys };
      if (sheet.productionMode === 'strict' && !complete) throw new StrictCompileRejected({
        gaps: progress.gaps!,
        preparedMedia: [...prepared.media].flatMap(([key, id]) => {
          const asset = prepared.project.assets.find(item => item.id === id);
          return asset?.sha256 ? [{ key, kind: asset.kind, sha256: asset.sha256,
            ...(asset.kind === 'audio' && asset.durationMs && { durationMs: asset.durationMs }) }] : [];
        }),
      });
      const delivery = complete ? 'editable-project' : 'editable-project-with-gaps';
      const receipt = { version: 2, hash, operationId, source: sheet.source, projectId: creation.project.id, delivery,
        preparationMs: Math.round(performance.now() - preparationStart), ingestMs,
        ...(generated && { voiceBatch: { ...generated.receipt, assemblyWorkMs: Math.round(assemblyMs),
          earlyShotKeys: streamed!.stagedIds.filter(item => creation.project.shots.some(shot => shot.id === item.shotId &&
            item.dialogueIds.every(id => shot.dialogues.some(line => line.id === id)))).map(item => item.key) } }),
        audioPreparation: { analysisWorkMs: Math.round(analysisMs),
          analyzedRecordings: (await Promise.all(analyzed.values())).filter(row => row.length).length,
          ...(batchFfmpegSpawns > 0 && { ffmpegSpawns: batchFfmpegSpawns, tempBytesWritten: batchTempBytesWritten }),
          lines: Object.entries(levels).map(([ordinal, samples]) => ({ ordinal: Number(ordinal),
            audioAssetId: audio[Number(ordinal)], windowMs: 40, windows: samples.length,
            silent: samples.filter(item => !item.level).length, emphasized: samples.filter(item => item.level >= .72).length })) },
        ...(cast && { cast: cast.cast, castSource: { projectId: action.castSource!.projectId, sha256: action.castSource!.sha256 } }),
        media: [...Object.keys(media).map((key, index) => {
          const result = prepared.imports[index]!;
          const id = prepared.media.get(key);
          if (!id) return { key, sourceName: result.sourceName, importStatus: result.status, code: result.code };
          const asset = prepared.project.assets.find(item => item.id === id)!;
          const recordingOrdinals = Object.entries(recordings).filter(([, value]) => value === key).map(([ordinal]) => Number(ordinal));
          return { key, ...(recordingOrdinals.length && { recordingOrdinals }), assetId: id, sha256: asset.sha256, kind: asset.kind,
            ...(asset.sha256 && reused.has(asset.sha256) && { durationSourceOperationId: action.reusePreparationOperationId }),
            sourceName: result.sourceName, importStatus: result.status };
        }), ...[...new Set(prepared.voices)].map(assetId => ({ assetId, kind: 'audio',
          sha256: prepared.project.assets.find(asset => asset.id === assetId)!.sha256,
          recordingOrdinals: generated!.ready.filter((_, index) => prepared.voices[index] === assetId).map(row => row.ordinal),
        })), ...(cast?.media ?? [])],
        shots: creation.shots, dialogues: creation.dialogues,
        issues: plan.receipt.shots.map((row, index) => ({ key: row.key, proposed: row.proposed,
          materialAuthorization: row.materialAuthorization, sceneIssues: row.missingOrConflicts,
          references: row.references.map(item => {
            const original = sheet.shots[index]!.references?.find(ref => ref.key === item.key);
            return { key: item.key, status: item.status, binding: item.binding,
              ...(original?.kind === 'assembly' && item.kind === 'assembly' && original.id !== item.id &&
                { sourceId: original.id, assemblyId: item.id }),
              ...(original?.kind === 'asset' && item.kind === 'asset' && original.id !== item.id &&
                { sourceId: original.id, assetId: item.id }) };
          }),
          requirements: row.requirements.map(item => ({ key: item.key, kind: item.kind,
            ...(item.candidates && { candidates: item.candidates, ...sourceCandidates(item.candidates) }),
            status: item.status === 'candidate-bound' ? 'saved' : item.status, message: item.message })),
          ...(row.held && { held: true, pendingDependencies: row.pendingDependencies }),
          performances: row.performances?.map(item => ({ directiveId: item.directiveId, status: item.status })),
          dialogues: row.dialogues?.map(item => ({ ordinal: item.ordinal, status: item.status })) })),
        gaps: progress.gaps, authorization: plan.receipt.authorization, deliveryChecks: plan.receipt.deliveryChecks,
        saveStatus: 'saved', next: 'open-editor' };
      assertAccess();
      // The actual project identity is known before publication. Persist it
      // first so a subsequent project-only read grant can verify this result
      // after a restart (without trusting a caller-supplied project ID).
      await recovery.bindProject(operationId, hash, dest, creation.project.id);
      assertAccess();
      progress.phase = '交付';
      const publicationGuard = () => { assertAccess(); prepared.assertImportedRoot(); };
      const expected = new Map<string, string>();
      for (const asset of creation.project.assets) {
        const imported = prepared.project.assets.find(item => item.id === asset.id);
        if (!asset.sha256 || imported?.sha256 !== asset.sha256 || imported.relativePath !== asset.relativePath || imported.kind !== asset.kind)
          throw new EpisodeCompileRejected('待交付素材缺少已导入的精确版本。');
        stageLedger.assertFile(path.join(prepared.projectRoot, asset.relativePath));
        expected.set(asset.relativePath, asset.sha256);
      }
      const saved = await new ProjectService({ structureFiles: this.services.structureFiles }).publishEpisode(parent, creation.project, prepared.projectRoot, JSON.stringify(receipt, null, 2), publicationGuard, scope.retainReservation,
        { ledger: publicationLedger, sourceLedger: stageLedger, expected });
      completed = { status: 'completed', phase: '完工', projectRoot: saved.projectRoot, projectId: saved.project.id,
        receiptPath, shotCount: saved.project.shots.length, saveStatus: 'saved', delivery, next: 'open-editor' };
    } catch (error) {
      if (error instanceof OwnedDirectoryChangedError || error instanceof AtomicWriteCommitRejectedError && error.cause instanceof OwnedDirectoryChangedError)
        progress.cleanupPending = true;
      throw error;
    } finally {
      // Confirm the final reservation is no longer present promptly after a
      // known rollback, without permitting a duplicate after an unknown move.
      if (!completed && !progress.cleanupPending) {
        try { scope.releaseUnpublished(); } catch { progress.cleanupPending = true; }
      }
      let cleaned = false;
      try { assertOwned(); cleaned = await stageLedger.cleanupWithin(); } catch { /* Preserve moved or inaccessible trees. */ }
      if (!cleaned) { progress.cleanupPending = true; progress.message = '本次暂存目录身份已变化或清理未完成；未知目录已保留，请人工核对。'; }
    }
    if (completed) {
      // No asynchronous cleanup can separate the final evidence check from
      // the successful task acknowledgement. Keep a published but modified
      // destination intact for manual reconciliation instead of deleting it.
      scope.assertCurrent(); publicationLedger.assertFinalizedFiles();
      if (publicationLedger.cleanupPending) progress.cleanupPending = true;
      Object.assign(progress, completed);
    }
  }

  private async produce({ parentDirectory, sheet }: Submission, hash: string, progress: Progress, access: Access, legacy?: LegacyAdmission) {
    const assertOutput = (parent: string, name = sheet.name) => {
      // The parent holds the temporary assembly while the new project is being made.
      if (!access.canOperate(parent, 5) || !access.canOperate(parent, 4) ||
          (!access.canOperate(path.join(parent, name + '.pandastage'), 5, undefined, true) ||
          !access.canOperate(path.join(parent, name + '.pandastage'), 4, undefined, true)))
        throw new EpisodeAccessDenied(5);
    };
    const assertLexicalSource = (source: string) => assertLexicalEpisodeSource(access, source);
    const sources = new Set([sheet.faceLibraryPath, ...Object.values(sheet.media),
      ...sheet.cast.flatMap(row => [row.sourcePath, ...(row.extraFaceLibraryPath ? [row.extraFaceLibraryPath] : [])])]);
    const confirmedSources = new Set<string>();
    const assertSources = () => {
      // The target project does not yet exist, so an existing-project-only L4
      // grant cannot silently authorize copying into a new project.
      // As for episode.compile, share only an unconditional directory grant
      // inside this synchronous check. Re-evaluate it after every await.
      assertCompileSources(access, [...sources, ...confirmedSources]);
    };
    assertOutput(parentDirectory);
    const parent = await realpath(parentDirectory);
    const dest = path.join(parent, sheet.name + '.pandastage');
    if (legacy && dest !== legacy.destination) throw new OwnedDirectoryChangedError();
    const assertAccess = () => {
      assertOutput(parentDirectory);
      if (parent !== parentDirectory) assertOutput(parent);
      assertSources();
    };
    // One synchronous witness sweep already checked the whole grant set.
    // Keep each pin's own path, identity and authorization checks. Never
    // share this decision across a promise, disk copy or publication step.
    let checkingPins = false;
    const assertProductionSource = (source: string, lexicalOnly: boolean) => {
      if (!checkingPins) assertAccess();
      if (lexicalOnly) assertLexicalSource(source);
      else if (!access.canOperate(source, 4)) throw new EpisodeAccessDenied(4);
      if (!lexicalOnly) confirmedSources.add(source);
    };
    assertOutput(parent);
    const receiptPath = path.join(dest, 'episode-receipt.json');
    const exists = await stat(dest).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
      return null;
    });
    if (exists) {
      if (legacy) legacy.observedExisting = true;
      const assertReuse = (source: string, lexicalOnly = false) => {
        assertOutput(parentDirectory);
        assertOutput(parent);
        if (lexicalOnly) assertLexicalSource(source);
        else if (!access.canOperate(source, 4)) throw new EpisodeAccessDenied(4);
      };
      const readDocument = async (source: string) => {
        try { return await readScopedSelectedSourceBytes(source, assertReuse, MAX_EPISODE_REUSE_JSON_BYTES); }
        catch (error) {
          assertReuse(source, true);
          if (error instanceof SelectedSourceAccessDenied) throw error;
          throw new Error('原工程或回执无法安全读取。', { cause: error });
        }
      };
      const receipt = await readDocument(receiptPath);
      let prior;
      try { prior = JSON.parse(receipt.bytes.toString('utf8')); }
      catch (error) { throw new Error('原单回执格式无效。', { cause: error }); }
      if (!prior || typeof prior !== 'object' || !Array.isArray(prior.shots) || !Array.isArray(prior.actors))
        throw Error('原单回执不完整。');
      if (prior.hash !== hash) throw Error('目标工程已有其他制作单，请另存副本。');
      // Identical input and destination can belong to a later production.
      // An older receipt without an operation ID needs an already bound project.
      if (legacy && ((prior.operationId !== undefined ? prior.operationId !== legacy.operationId : !legacy.projectId) ||
          (legacy.projectId && prior.projectId !== legacy.projectId))) throw Error('无法确认是原制作单的工程，请打开原工程核对。');
      const projectFile = await readDocument(path.join(dest, 'project.json'));
      const saved = await new ProjectService().openReadOnly(dest, projectFile.bytes).catch(error => {
        throw new Error('原工程格式无效。', { cause: error });
      });
      if (saved.project.id !== prior.projectId) throw Error('原工程已替换，请核对回执。');
      if (prior.shots.length !== sheet.shots.length || prior.actors.length !== sheet.cast.length)
        throw Error('原单回执不完整。');
      for (const actor of prior.actors) {
        if (!saved.project.characters.some(c => c.id === actor.characterId)) throw Error('原演员已变更。');
      }
      for (const row of prior.shots) {
        const shot = saved.project.shots.find(s => s.id === row.shotId);
        const line = shot?.dialogues.find(d => d.id === row.dialogueId);
        if (!line || !shot?.audioClips.some(c => c.id === line.audioClipId && c.assetId === row.voiceId))
          throw Error('原单的台词或录音已变更，保留现有工程。');
      }
      const hints = [Array.isArray(prior.missingMouths) && prior.missingMouths.length ? '部分镜头待补口型' : '',
        Array.isArray(prior.missingExpressions) && prior.missingExpressions.length ? '部分表情沿用角色默认外观' : ''].filter(Boolean);
      const { checkFiles } = await checkEpisodeDelivery(dest, saved.project, access, hints);
      if (hints.length) progress.message = hints.join('；') + '，详见回执。';
      if (legacy && !legacy.projectId) await legacy.bindProject(saved.project.id);
      await receipt.assertCurrent();
      await projectFile.assertCurrent();
      checkFiles();
      assertReuse(receiptPath);
      assertReuse(path.join(dest, 'project.json'));
      Object.assign(progress, { status: 'completed', phase: '复用', projectId: saved.project.id,
        projectRoot: dest, receiptPath, shotCount: saved.project.shots.length });
      return;
    }
    if (legacy?.replayOnly) throw new EpisodeCompileRejected('原制作单结果待核对，不会自动重新建工程。');
    assertAccess();
    const staging = await mkdtemp(path.join(parent, '.episode-'));
    try {
      assertAccess();
      progress.phase = '本机配音';
      const assembly = await new ProjectService().createAt(staging, 'Assembly', { name: sheet.name });
      const owner = cacheOwner(dest, assembly.project.id);
      const partialPins: (() => void)[] = [];
      const partialCheckpoint = legacy?.partialEpisode;
      const partial = partialCheckpoint ? await (async () => {
        const previous = path.join(parent, '可拍分镜草稿-' + partialCheckpoint.id + '.pandastage');
        const read = async (file: string) => readScopedSelectedSourceBytes(path.join(previous, file),
          assertProductionSource, MAX_EPISODE_REUSE_JSON_BYTES);
        const priorReceipt = await read('episode-receipt.json');
        const priorFile = await read('project.json');
        if (digestActor(priorReceipt.bytes) !== partialCheckpoint.digest) throw Error('分镜草稿回执有变化，请先核对原草稿。');
        const mapping = JSON.parse(priorReceipt.bytes.toString('utf8')) as { projectId: string; media?: Record<string, string>; missingExpressions?: MissingEpisodeExpression[]; missingMouths?: { shot: string; role: string }[]; mapping: { index?: number; key: string; id: string; bgm?: string; voiceRequestOrdinal?: number }[] };
        const previousProject = (await new ProjectService().openReadOnly(previous, priorFile.bytes)).project;
        if (mapping.projectId !== previousProject.id) throw Error('分镜草稿身份已变化。');
        partialPins.push(priorReceipt.assertCurrentSync, priorFile.assertCurrentSync, pinOwnedDirectory(previous));
        return { previous, previousProject, mapping };
      })() : undefined;
      const retainedIndices = new Set<number>();
      const retainedShotIds = new Set<string>();
      const retainedIndexByShot = new Map<string, number>();
      for (const item of partial?.mapping.mapping ?? []) {
        const matches = sheet.shots.flatMap((row, index) => row.id === item.key ? [index] : []);
        // New receipts pin original order, not a non-unique author label.
        // An old receipt without an ordinal is valid only if its key is unique.
        const index = item.index ?? (matches.length === 1 ? matches[0] : undefined);
        if (index === undefined || !Number.isInteger(index) || sheet.shots[index]?.id !== item.key ||
            retainedIndices.has(index) || retainedShotIds.has(item.id))
          throw Error('分镜草稿索引变化或重名歧义，请核对原稿。');
        retainedIndices.add(index); retainedShotIds.add(item.id); retainedIndexByShot.set(item.id, index);
      }
      const retainedFiles = partial && await checkEpisodeDelivery(partial.previous, { ...partial.previousProject,
        shots: partial.previousProject.shots.filter(shot => retainedShotIds.has(shot.id)) }, access);
      if (retainedFiles) partialPins.push(retainedFiles.checkFiles);
      for (const pin of partialPins) pin();
      const pendingIndices = sheet.shots.flatMap((_, index) => retainedIndices.has(index) ? [] : [index]);
      const pendingShots = pendingIndices.map(index => sheet.shots[index]!);
      // Original authorization is rechecked throughout; retained physical
      // copies do not require the now-offline original's bytes.
      const mediaKeys = (rows: typeof pendingShots) => new Set(rows.flatMap(row => [
        row.background, row.image, row.prop, row.soundIn, row.soundOut,
        ...(row.silence ? [] : [sheet.music]), ...row.actors.map(actor => actor.overlay)].filter(key => !!key)));
      const needed = mediaKeys(pendingShots);
      const retainedKeys = mediaKeys([...retainedIndices].map(index => sheet.shots[index]!));
      if (partial && [...needed].some(key => key && retainedKeys.has(key) && !partial.mapping.media?.[key]))
        throw Error('旧分镜草稿缺少共用素材版本证明，请核对原稿。');
      const pendingSheet = partial ? { ...sheet, shots: pendingShots,
        media: Object.fromEntries(Object.entries(sheet.media).filter(([key]) => needed.has(key))) } : sheet;

      const { recordings, requestOrdinals: pendingOrdinals, requestCount } = pendingShots.length
        ? await speak(pendingSheet, staging, this.services.productionCache, assertAccess, owner)
        : { recordings: [], requestOrdinals: [], requestCount: 0 };
      progress.phase = '导入和测量';
      const { projectRoot, project, voices: pendingVoices, media } = await importMedia(staging, pendingSheet, recordings, this.services.audioProbe,
        assertAccess, assertProductionSource, { assembly });
      if (partial) {
        const retainedAssets = new Set(partial.mapping.mapping.flatMap(item => {
          const closure = projectShotAssetClosure(partial.previousProject, item.id);
          if (!closure || closure.issueCount) throw Error('分镜草稿引用变化，请先核对原稿。');
          return [...closure.assetIds];
        }));
        for (const [key, currentId] of media) {
          const oldId = partial.mapping.media?.[key];
          // Only compare keys present in the retained shot closure. A key
          // imported during the first batch but never used is not frozen.
          if (!oldId || !retainedAssets.has(oldId)) continue;
          const oldAsset = partial.previousProject.assets.find(row => row.id === oldId);
          const currentAsset = project.assets.find(row => row.id === currentId);
          if (!oldAsset?.sha256 || oldAsset.sha256 !== currentAsset?.sha256)
            throw Error('分镜草稿与待拍镜头共用素材版本不同，请核对原稿。');
        }
      }
      const voices: string[] = [], requestOrdinals: number[] = [];
      for (const [position, index] of pendingIndices.entries()) {
        voices[index] = pendingVoices[position]!;
        requestOrdinals[index] = pendingOrdinals[position]!;
      }
      const cast = new Map<string, EpisodeActor>();
      const actors = [];
      const castStart = performance.now();
      const guardDraft = (name: string) => {
        assertAccess(); assertOutput(parentDirectory, name); if (parent !== parentDirectory) assertOutput(parent, name);
      };
      const { results, assertCurrent, originals } = await prepareCast(sheet, this.services, owner, parent, staging, assertAccess,
        assertProductionSource, progress, guardDraft, legacy, partial?.previousProject);
      const guardMerge = (includePartial = false) => {
        assertAccess();
        checkingPins = true;
        try {
          assertCurrent();
          if (includePartial) for (const pin of partialPins) pin();
        } finally { checkingPins = false; }
      };
      guardMerge();
      const castPreparedMs = Math.round(performance.now() - castStart);
      const faceImages = new Map<string, typeof project.assets[number]>();
      for (const [index, result] of results.entries()) {
        if (!result) continue;
        const { actor, recovered } = result;
        const row = sheet.cast[index]!;
        assertAccess();
        for (const asset of actor.project.assets) {
          if (asset.kind === 'image' && asset.mimeType === 'image/png' && asset.sha256 &&
              asset.id === expressionImageId(asset.sha256)) {
            const existing = faceImages.get(asset.id);
            if (existing) {
              if (existing.kind !== 'image' || existing.sha256 !== asset.sha256 ||
                  existing.width !== asset.width || existing.height !== asset.height) throw Error('表情素材身份冲突');
              continue;
            }
            faceImages.set(asset.id, asset);
          }
          const relativePath = 'assets/' + asset.id + path.extname(asset.relativePath);
          const srcPath = path.join(actor.projectRoot, asset.relativePath);
          const dstPath = path.join(projectRoot, relativePath);
          if (recovered) {
            if (!asset.sha256) throw Error('找回的演员素材缺少身份');
            await copyScopedSelectedSource(srcPath, dstPath, assertProductionSource, assertAccess, { expectedSha256: asset.sha256 });
          } else try {
            await link(srcPath, dstPath);
          } catch {
            await copyFile(srcPath, dstPath);
          }
          project.assets.push({ ...asset, relativePath });
        }
        project.characters.push(...actor.project.characters);
        project.animations.push(...actor.project.animations);
        project.voiceProfiles.push(...actor.project.voiceProfiles);
        cast.set(row.role, actor);
        actors.push({ ...actor.receipt, recovered, role: row.role, characterId: actor.characterId, actionIds: actor.actionIds,
          expressionIds: actor.expressionIds, mouthPartId: actor.mouthPartId });
      }
      progress.phase = '排镜';
      project.name = sheet.name;
      Object.assign(project.subtitleStyles[0]!, { fontSize: 40, strokeWidth: 7, maxWidth: 1600,
        backgroundColor: '#0a141100', strokeColor: '#0B0B10', textColor: '#FFF9E2' });
      const missingExpressions: MissingEpisodeExpression[] = [];
      const missingMouths: { shot: string; role: string }[] = [];
      guardMerge();
      if (progress.failedActors?.length) {
        const missing = new Set(progress.failedActors);
        const ready = sheet.shots.flatMap((shot, index) => missing.has(shot.speaker) ||
          shot.actors.some(placement => missing.has(placement.role)) ? [] : [index]);
        if (legacy && ready.length && !legacy.partialEpisode) {
          const subset = { ...sheet, shots: ready.map(index => sheet.shots[index]!) };
          project.shots = episodeTimeline(project, subset, cast, media, ready.map(index => voices[index]!),
            item => missingExpressions.push(item), item => missingMouths.push(item));
          const id = randomUUID(), name = '可拍分镜草稿-' + id;
          const shots = subset.shots.map(shot => shot.id);
          const receipt = JSON.stringify({ partial: true, failedActors: progress.failedActors, shots,
            projectId: project.id, media: Object.fromEntries(media), mapping: subset.shots.map((shot, index) => ({ index: ready[index]!, key: shot.id, id: project.shots[index]!.id, voiceRequestOrdinal: requestOrdinals[ready[index]!],
              bgm: stableReceiptJson(project.shots[index]!.audioClips.filter(clip => clip.role === 'bgm')) })),
            missingMouths, missingExpressions });
          await new ProjectService({ structureFiles: this.services.structureFiles }).publishEpisode(parent, { ...project, name }, projectRoot, receipt,
            () => { guardDraft(name); assertCurrent(); });
          legacy.partialEpisode = { id, digest: digestActor(receipt) };
          progress.partialDraft = { folder: name + '.pandastage', shots };
        }
        throw Error('演员装配未完成：' + progress.failedActors.join('、') + '。未发布整集。');
      }
      const preparedShots = episodeTimeline(project, pendingSheet, cast, media, pendingVoices,
        item => missingExpressions.push(item), item => missingMouths.push(item));
      project.shots = [];
      for (const [position, index] of pendingIndices.entries()) project.shots[index] = preparedShots[position]!;
      // The checkpoint binds the exact original draft receipt, not merely a
      // filename. Reuse independent shots and their local media by stable ID.
      if (partial) {
        const { previous, previousProject, mapping } = partial;
        missingExpressions.push(...(mapping.missingExpressions ?? []));
        missingMouths.push(...(mapping.missingMouths ?? []));
        const previousBgm = new Map<string, string | undefined>();
        for (const item of mapping.mapping) {
          const index = retainedIndexByShot.get(item.id);
          const shot = previousProject.shots.find(row => row.id === item.id);
          const closure = shot && collectProjectResourceClosure(previousProject, [{ kind: 'whole-shot', id: shot.id }]);
          if (index === undefined || !shot || !closure || closure.issues.length) throw Error('分镜草稿引用变化，请先核对原草稿。');

          for (const definition of closure.animations) {
            const current = project.animations.find(row => row.id === definition.id);
            const original = originals.get(definition.id);
            if (!current || stableReceiptJson(current) !== stableReceiptJson(definition) &&
                (!original || stableReceiptJson(original) !== stableReceiptJson(definition)))
              throw Error('分镜草稿动作结构或共享覆写有变化，请核对原稿。');
          }
          const speakers = new Set([sheet.shots[index]!.speaker, ...sheet.shots[index]!.actors.map(actor => actor.role)]);
          for (const role of speakers) {
            const actor = cast.get(role);
            // An actor that was replaced cannot silently inherit the old shot.
            if (actor && !previousProject.characters.some(character =>
              character.id === actor.characterId && (stableReceiptJson(character) === stableReceiptJson(
                project.characters.find(current => current.id === actor.characterId)) ||
                  stableReceiptJson(character) === stableReceiptJson(originals.get(actor.characterId)))))
              throw Error('分镜草稿演员身份变化，请核对原草稿。');
          }
          const dialogue = shot.dialogues[0];
          const audio = dialogue && shot.audioClips.find(clip => clip.id === dialogue.audioClipId);
          if (!dialogue || !audio) throw Error('分镜草稿原录音变化，请核对原草稿。');
          if (dialogue.voiceProfileId && !project.voiceProfiles.some(row => row.id === dialogue.voiceProfileId)) {
            const profile = previousProject.voiceProfiles.find(row => row.id === dialogue.voiceProfileId);
            if (!profile) throw Error('分镜草稿声音身份变化，请核对原草稿。');
            project.voiceProfiles.push(profile);
          }
          for (const assetId of closure.assetIds) {
            const asset = previousProject.assets.find(row => row.id === assetId);
            const existing = project.assets.find(row => row.id === assetId);
            if (!asset?.sha256 || (existing && existing.sha256 !== asset.sha256)) throw Error('分镜草稿素材身份冲突。');
            const src = path.join(previous, asset.relativePath);
            // The retained shot's closure was already pinned before new work started.
            // Do not accept a dependency omitted by the initial closure.
            if (!retainedFiles?.uses.has(assetId)) throw Error('分镜草稿素材范围变化。');
            if (!existing) {
              const relativePath = 'assets/' + asset.id + path.extname(asset.relativePath);
              await copyScopedSelectedSource(src, path.join(projectRoot, relativePath), assertProductionSource, assertAccess, { expectedSha256: asset.sha256 });
              project.assets.push({ ...asset, relativePath });
            }
          }
          for (const style of previousProject.subtitleStyles) if (!project.subtitleStyles.some(row => row.id === style.id))
            project.subtitleStyles.push(style);
          project.shots[index] = shot; voices[index] = audio.assetId;
          requestOrdinals[index] = item.voiceRequestOrdinal ?? 0;
          previousBgm.set(shot.id, item.bgm);
        }
        for (const [key, id] of Object.entries(mapping.media ?? {})) {
          if (!media.has(key) && project.assets.some(asset => asset.id === id)) media.set(key, id);
        }
        // The full sequence has changed; recompute *only* generated BGM
        // spans from the actual preceding finished shots. Preserve every
        // other clip and manually adjusted shot. Never discard edited BGM.
        let musicTime = 0;
        for (const shot of project.shots) {
          const bgm = shot.audioClips.filter(clip => clip.role === 'bgm');
          if (!bgm.length) continue;
          const first = bgm[0]!;
          const asset = project.assets.find(row => row.id === first.assetId);
          if (asset?.kind !== 'audio' || !asset.durationMs) throw Error('分镜草稿背景音乐缺少原件。');
          const duration = asset.durationMs;
          if (first.offsetMs === musicTime % duration) {
            musicTime += bgm.reduce((sum, clip) => sum + clip.endMs - clip.startMs, 0);
            continue;
          }
          if (previousBgm.has(shot.id) && previousBgm.get(shot.id) !== stableReceiptJson(bgm))
            throw Error('分镜草稿背景音乐有手调，请核对原稿。');
          const replacement: typeof bgm = [];
          for (let cursor = 0; cursor < shot.durationMs;) {
            const offsetMs = musicTime % duration;
            const span = Math.min(shot.durationMs - cursor, duration - offsetMs);
            replacement.push({ ...first, id: randomUUID(), startMs: cursor, endMs: cursor + span, offsetMs });
            musicTime += span; cursor += span;
          }
          shot.audioClips = [...shot.audioClips.filter(clip => clip.role !== 'bgm'), ...replacement];
        }
      }
      const shots = project.shots.map((shot, index) => ({
        key: sheet.shots[index]!.id, shotId: shot.id, dialogueId: shot.dialogues[0]!.id, voiceId: voices[index],
        voiceRequestOrdinal: requestOrdinals[index]!, ...(retainedIndices.has(index) && { reusedRetainedShot: true }),
        audioMs: shot.dialogues[0]!.endMs - shot.dialogues[0]!.startMs, durationMs: shot.durationMs,
        layers: shot.layers.map(layer => layer.id),
      }));
      const receipt = { hash, operationId: legacy?.operationId, projectId: project.id, actors,
        castTiming: { castPreparedMs, throughMergeMs: Math.round(performance.now() - castStart),
          freshActorSumMs: actors.reduce((total, actor) => total + (actor.recovered ? 0 : actor.elapsedMs), 0) },
        ...(missingMouths.length && { missingMouths }),
        ...(missingExpressions.length && { missingExpressions }), voice: sheet.voice, media: Object.fromEntries(media),
        voiceBatch: { source: 'windows-sapi', locale: 'zh-CN', format: 'wav', lineCount: sheet.shots.length,
          requestCount, reusedLineCount: sheet.shots.length - requestCount }, shots };
      const document = JSON.stringify(receipt, null, 2);
      guardMerge(true);
      await legacy?.beforeDelivery();
      guardMerge(true);
      progress.phase = '交付';
      let assertPublished: (() => void) | undefined;
      const saved = await new ProjectService({ structureFiles: this.services.structureFiles }).publishEpisode(parent, project, projectRoot, document, assertAccess,
        check => { assertPublished = check; }, undefined, () => guardMerge(true));
      // The receipt carries the operation ID across a lost acknowledgement.
      // Bind only published projects, so a pre-publication failure can retry.
      await legacy?.bindProject(project.id);
      assertOutput(parentDirectory); assertOutput(parent);
      if (!assertPublished) throw new OwnedDirectoryChangedError();
      assertPublished();
      Object.assign(progress, { status: 'completed', throughPublicationMs: Math.round(performance.now() - castStart),
          phase: missingMouths.length ? '排镜完成，部分镜头待补口型，详见回执' : missingExpressions.length ? '完工，' + missingExpressions.length + ' 处表情沿用角色默认外观，详见回执' : '完工',
          projectRoot: saved.projectRoot,
        projectId: project.id, receiptPath, shotCount: shots.length });
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

type PreparedActor = Awaited<ReturnType<typeof assembleT01Actor>>;
type CastResult = { actor: PreparedActor; recovered: boolean };
function withActorPublicationTiming(receipt: PreparedActor['receipt'], publicationMs: number): PreparedActor['receipt'] {
  return { ...receipt, elapsedMs: receipt.elapsedMs + publicationMs, ...(receipt.timings && { timings: {
    ...receipt.timings, saveMs: receipt.timings.saveMs + publicationMs, totalMs: receipt.timings.totalMs + publicationMs,
  } }) };
}
const draftName = (id: string) => '演员草稿-' + id;
const digestActor = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

// A director can rename an action or its animation without changing any
// drawing, binding, or shot. Recover the exact original to check BOTH sides
// against the hash pinned by the operation, not just the current actor ID.
function actorLabels(project: PreparedActor['project']) {
  return { updatedAt: project.updatedAt,
    animations: project.animations.map(row => row.name),
    actions: project.characters.map(row => row.actions?.map(action => action.name) ?? []) };
}

/** The existing operation checkpoint, not a file found by scanning, vouches
 * for an exact actor receipt. A changed original is a fresh assembly; an
 * edited draft is never overwritten or silently substituted for the original. */
async function prepareCast(sheet: EpisodeSheet, services: Services, owner: string, parent: string, staging: string,
  guard: () => void, assertSource: NonNullable<EpisodeCastInput['assertSourceAccess']>, progress: Progress,
  guardDraft: (name: string) => void, legacy?: LegacyAdmission, storyboard?: PreparedActor['project']) {
  const results: (CastResult | undefined)[] = [];
  const witnesses: (() => void)[] = [];
  const failed: string[] = [];
  const originals = new Map<string, PreparedActor['project']['animations'][number] | PreparedActor['project']['characters'][number]>();
  const retained = new Map(legacy?.actorDrafts?.map(draft => [draft.index, draft]));
  // Only an authenticated current receipt can opt into the existing
  // damaged-source rebuild path. Never replace an unproven legacy draft.
  const currentDrafts = new Set<number>();
  const restore = async (draft: ActorDraft): Promise<PreparedActor | undefined> => {
    const projectRoot = path.join(parent, draftName(draft.id) + '.pandastage');
    assertSource(projectRoot, true);
    const check = pinOwnedDirectory(projectRoot);
    const pins = [check];
    const read = async (name: string) => {
      check();
      const file = await readScopedSelectedSourceBytes(path.join(projectRoot, name), assertSource, MAX_EPISODE_REUSE_JSON_BYTES);
      check(); pins.push(file.assertCurrentSync);
      return file.bytes;
    };
    const bytes = await read('episode-receipt.json');
    if (digestActor(bytes) !== draft.digest) throw Error('演员草稿回执已变化');
    const { actor, projectDigest, labels } = JSON.parse(bytes.toString('utf8')) as {
      actor: Omit<PreparedActor, 'delta' | 'project' | 'projectRoot' | 'assertPrepared'>; projectDigest: string; labels?: ReturnType<typeof actorLabels>;
    };
    if (labels) currentDrafts.add(draft.index);
    const row = sheet.cast[draft.index]!;
    const paths = [row.sourcePath, sheet.faceLibraryPath, row.extraFaceLibraryPath];
    for (const [index, digest] of [actor.receipt.sourceSha256, ...(actor.receipt.faceSourceHashes ?? [])].entries()) {
      if (!paths[index]) return;
      const source = await verifyScopedSelectedSourceDigest(paths[index]!, assertSource, digest);
      if (!source.matches) return;
      pins.push(source.assertCurrentSync);
    }
    const { project } = await new ProjectService().openReadOnly(projectRoot, await read('project.json'));
    check(); guard();
    let original;
    if (digestActor(stableReceiptJson(project)) !== projectDigest && digestActor(JSON.stringify(project)) !== projectDigest) {
      // Old receipts pinned the full actor digest but no label snapshot. The
      // retained storyboard is a candidate source of the previous spellings,
      // never independent proof: require the original full digest below.
      const priorLabels = labels ?? {
        updatedAt: project.updatedAt,
        animations: project.animations.map(item => storyboard?.animations.find(old => old.id === item.id)?.name ?? item.name),
        actions: project.characters.map(item => {
          const old = storyboard?.characters.find(candidate => candidate.id === item.id);
          return item.actions?.map(action => old?.actions?.find(candidate => candidate.id === action.id)?.name ?? action.name) ?? [];
        }),
      };
      original = { ...project, updatedAt: priorLabels.updatedAt,
        animations: project.animations.map((row, i) => ({ ...row, name: priorLabels.animations[i]! })),
        characters: project.characters.map((row, i) => ({ ...row,
          actions: row.actions?.map((action, j) => ({ ...action, name: priorLabels.actions[i]![j]! })) })) };
      if (digestActor(stableReceiptJson(original)) !== projectDigest && digestActor(JSON.stringify(original)) !== projectDigest)
        throw new EpisodeCompileRejected('演员“' + row.name + '”的动作、绑定或草稿内容有变化，请先核对原演员草稿。');
    }
    const { assets, animations, characters, voiceProfiles } = project;
    for (const asset of assets) {
      if (!asset.sha256) return;
      const file = await verifyScopedSelectedSourceDigest(path.join(projectRoot, asset.relativePath), assertSource, asset.sha256);
      if (!file.matches) return;
      pins.push(file.assertCurrentSync);
    }
    for (const pin of pins) pin();
    witnesses.push(...pins);
    if (original) for (const item of [...original.animations, ...original.characters]) originals.set(item.id, item);
    if (draft.publicationMs !== undefined) {
      actor.receipt = withActorPublicationTiming(actor.receipt, draft.publicationMs);
    }
    return { ...actor, projectRoot, project, delta: { assets, animations, characters, voiceProfiles } };
  };
  const updateProgress = () => {
    progress.actorDrafts = [...retained.values()].sort((a, b) => a.index - b.index).map(({ index, id }) =>
      ({ role: sheet.cast[index]!.role, folder: draftName(id) + '.pandastage' }));
  };
  async function retain(index: number, result: PreparedActor) {
    if (!legacy) return;
    const { project, projectRoot, revision, characterId, actionIds, expressionIds, mouthPartId, poses, receipt } = result;
    const actor = { revision, characterId, actionIds, expressionIds, mouthPartId, poses, receipt };
    const id = randomUUID();
    const snapshot = { ...project, name: draftName(id) };
    let payload = '';
    const started = performance.now();
    await new ProjectService({ structureFiles: services.structureFiles }).publishEpisode(parent, snapshot, projectRoot, normalized => {
      payload = JSON.stringify({ actor, labels: actorLabels(normalized), projectDigest: digestActor(stableReceiptJson(normalized)) });
      return payload;
    }, () => { guardDraft(snapshot.name); result.assertPrepared?.(); });
    const publicationMs = Math.round(performance.now() - started);
    result.receipt = withActorPublicationTiming(receipt, publicationMs);
    retained.set(index, { index, id, digest: digestActor(payload), publicationMs });
    legacy.actorDrafts = [...retained.values()];
    await legacy.retainActors(legacy.actorDrafts);
    updateProgress();
  }
  let next = 0;
  async function worker() {
    while (next < sheet.cast.length) {
      const index = next++, row = sheet.cast[index]!;
      try {
        guard();
        progress.phase = '装配 ' + row.name;
        const draft = retained.get(index);
        if (draft) {
          const prior = await restore(draft).catch(error => {
            if (error instanceof EpisodeCompileRejected || error instanceof SelectedSourceAccessDenied || error instanceof EpisodeAccessDenied) throw error;
            return undefined;
          });
          if (prior) { results[index] = { actor: prior, recovered: true }; updateProgress(); continue; }
          if (!currentDrafts.has(index))
            throw new EpisodeCompileRejected('无法核验演员“' + row.name + '”的原草稿或来源，请先核对' + draftName(draft.id) + '。');
          // Never replace a missing, damaged or edited result in place. Leave
          // the old folder for the director and rebuild this one role only.
          (progress.preservedDrafts ??= []).push({ role: row.role, folder: draftName(draft.id) + '.pandastage' });
          retained.delete(index);
          if (legacy) legacy.actorDrafts = [...retained.values()];
          updateProgress();
        }
        const session = services.createActorSession?.();
        try {
          const actor = await assembleT01Actor({ ...services, ...session, ...row, ...episodePosePlan(sheet, row), cacheOwner: owner, deferPublication: Boolean(session && legacy),
            faceLibraryPath: sheet.faceLibraryPath, expressionNames: [...new Set(sheet.shots.flatMap(shot => shot.actors.flatMap(
              placement => placement.role === row.role && placement.expression ? [placement.expression] : [])))],
            projectRoot: path.join(staging, randomUUID() + '.pandastage'), assertSourceAccess: assertSource });
          if (services.createActorSession) await retain(index, actor);
          results[index] = { actor, recovered: false };
        } finally { session?.close(); }
      } catch (error) {
        if (error instanceof EpisodeCompileRejected || error instanceof SelectedSourceAccessDenied || error instanceof EpisodeAccessDenied) throw error;
        if (error instanceof OwnedDirectoryChangedError) throw error;
        if (error instanceof ActorPosePreviewRequired) {
          guard(); assertSource(row.sourcePath, false);
          (progress.actorPreviews ??= []).push({ role: row.role, ...error.preview });
        }
        failed.push(row.role);
      }
    }
  }
  // Wait for both independent inspectors before allowing staging cleanup.
  const workers = await Promise.allSettled(Array.from({ length: services.createActorSession ? 2 : 1 }, worker));
  for (const outcome of workers) if (outcome.status === 'rejected') throw outcome.reason;
  guard();
  if (failed.length) {
    progress.failedActors = sheet.cast.filter(row => failed.includes(row.role)).map(row => row.role);
    if (!services.createActorSession) for (const [index, result] of results.entries()) {
      if (result && !result.recovered) await retain(index, result.actor);
    }
  }
  return { results, originals, assertCurrent() { for (const witness of witnesses) witness(); } };
}
