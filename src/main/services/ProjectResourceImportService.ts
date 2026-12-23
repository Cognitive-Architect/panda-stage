import { actionBindingHash, actionDefinitionHash, borrowedActionContentHash } from '../../domain/services/BorrowedCharacterAction';
import { characterActionSourceFrameIndexForTimeMs } from '../../domain/character-action-source-time';
import type { BorrowedActionOccurrence } from '../../domain/models/character';
import { reviewedLibraryProjectDigest } from './resource-library-review-seal';
import { assertLibraryImageTransfer } from '../../domain/services/PartSourceEvidenceService';
import { imageSourceIdentity } from '../../domain/models/partSourceEvidence';
import { applyResourceLibraryCharacterSync, previewResourceLibraryCharacterSync, type ResourceLibrarySyncContext } from '../../domain/services/ResourceLibraryCharacterSync';
import { remapBorrowedRigAssets, resolveEffectiveRig } from '../../domain/selectors/layerCharacterAppearance';
import type { ResourceLibraryMode, ResourceLibraryResourceKind } from '../../domain/models/importProvenance';
import { DEFAULT_RESOURCE_LIBRARY_MODE } from '../../domain/models/importProvenance';
import { installNativeLibraryDefinition, upgradeNativeLibraryDefinition } from './NativeLibraryInstallationService';
import type { BorrowedRig } from '../../domain/models/character';
import type { ExternalAppearanceApplyRequest, ExternalAppearanceApplyResponse, ExternalAppearanceImageRequest,
  ExternalAppearancePlanRequest, ExternalAppearancePlanResponse } from '../../shared/character-appearance-api';
import type { AssetCanvasImageReadResponse } from '../../shared/asset-canvas-image-api';
import { assertCharacterAppearanceConfirmed, planCharacterAppearance } from '../../domain/services/CharacterAppearanceService';
import { resolveCharacterPartVisualSource } from '../../domain/models/character';
import { scanAssetReferences, type ImageAsset } from '../../domain';
import { AssetCanvasImageService } from './AssetCanvasImageService';
import { commitTrackedGenesisProject } from './GenesisActorCreation';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  analyzeProjectResourceReuse,
  buildImportedProjectCandidate,
  buildProjectResourceImportCatalog,
  buildProjectResourceImportPreview,
  collectEffectiveImportScope,
  collectProjectResourceClosure,
  collectProjectUuidValues,
  findProvablyReusableTargetAssets,
  ProjectSchema,
  resolveDefinitionReusePlan,
  type Asset,
  type Character,
  type PlannedAssetTransfer,
  type Project,
  type ProjectAnimationDefinition,
  type ResolvedDefinitionReusePlan,
  type VoiceProfile,
} from '../../domain';
import {
  ProjectResourceImportContinuationSchema,
  ProjectResourceImportVisualResponseSchema,
  type ProjectResourceImportContinuation,
  type ProjectResourceImportVisualRequest,
  type ProjectResourceImportVisualResponse,
  ProjectResourceImportApplyRequestSchema,
  ProjectResourceImportChooseRequestSchema,
  ProjectResourceImportChooseResponseSchema,
  ProjectResourceImportPreviewRequestSchema,
  ProjectResourceImportPreviewResponseSchema,
  type ProjectResourceImportApplyRequest,
  type ProjectResourceImportChooseRequest,
  type ProjectResourceImportChooseResponse,
  type ProjectResourceImportErrorCode,
  type ProjectResourceImportOption,
  type ProjectResourceImportPreviewRequest,
  type ProjectResourceImportPreviewResponse,
  type ProjectResourceImportSelection,
} from '../../shared/project-resource-import-api';
import {
  type AssetImportService,
  allocateAssetTargetName,
  sanitizeAssetFileName,
} from './AssetImportService';
import type { AssetFileExtension } from '../../shared/asset-name';
import {
  AssetImportFileSystemCleanupError,
  AssetImportFileSystemService,
} from './AssetImportFileSystemService';
import { HashService } from './HashService';
import { MediaInspectionService } from './MediaInspectionService';
import { PathService } from './PathService';
import { ProjectService } from './ProjectService';
import { resolveProjectAssetPath } from './project-asset-path';

const MAX_SELECTIONS = 100;
const MAX_ACTIVE_SELECTIONS = 16;
const SELECTION_TTL_MS = 15 * 60 * 1_000;
const MAX_SVG_BYTES = 20 * 1024 * 1024;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export interface ProjectResourceImportSnapshot {
  project: Project;
  revision: number;
  openInstanceId?: number | null;
}

export interface ProjectResourceImportServiceOptions {
  projectService: ProjectService;
  getCurrentProjectSnapshot: (
    projectRoot: string,
  ) => ProjectResourceImportSnapshot | null;
  appearanceTransactions?: {
    importer: AssetImportService;
    getSavedProject: (root: string) => Project | null;
    settleRecoveredSave: (root: string, project: Project, revision: number, instance: number) => boolean;
  };
  fileSystem?: AssetImportFileSystemService;
  hashService?: HashService;
  inspectionService?: MediaInspectionService;
  pathService?: PathService;
  createId?: () => string;
  now?: () => Date;
}

export interface ProjectResourceImportOperation {
  projectRoot: string;
  projectId: string;
  openInstanceId?: number;
  project: Project;
  baseRevision: number;
  savedRevision: number;
  sourceProjectName: string;
  sourceProjectId?: string;
  sourceProjectUpdatedAt?: string;
  continuation?: ProjectResourceImportContinuation;
  importedAssets: Asset[];
  reusedAssetIds: string[];
  /** New assets copied after all eligible target files failed verification. */
  degradedAssetReuseCount: number;
  importedAnimations: ProjectAnimationDefinition[];
  reusedAnimationIds: string[];
  importedCharacters: Character[];
  reusedCharacterIds: string[];
  importedVoiceProfiles: VoiceProfile[];
  createdShotIds: string[];
  shotTemplateResults?: Array<{ sourceId: string; targetId: string; mode: 'instantiate' | 'retain' }>;
  importedShotTemplateIds?: string[];
  compositionResults?: { sourceId: string; targetId: string }[];
  wholeShotResults?: { sourceId: string; targetId: string }[];
  importedAnimationSegmentIds?: string[];
  importedActions?: { sourceId: string; characterId: string; actionId: string; reused?: true }[];
  importedMotionPresetIds?: string[];
  importedActionRecipeIds?: string[];
  nameConflicts: Array<{
    kind: 'character' | 'animation';
    sourceName: string;
    resolvedName: string;
  }>;
}

interface SelectionSession {
  sourceToken: string;
  createdAt: number;
  targetRoot: string;
  targetRealRoot: string;
  targetProject: Project;
  targetRevision: number;
  targetOpenInstanceId: number | null;
  sourceRoot: string;
  sourceProject: Project;
  sourceProjectName: string;
  options: ProjectResourceImportOption[];
  appearanceImages?: ReadonlyMap<string, { preview: ImageAsset; original: ImageAsset }>;
  appearanceRigs?: ReadonlyMap<string, BorrowedRig>;
  historicalFlashback?: { original: Project; projection: Project; selection: ProjectResourceImportSelection; occurrence: BorrowedActionOccurrence; authorize(): Promise<boolean> };
  library?: { entryId: string; versionId: string; characterId: string; reviewedDigest?: string; mode?: ResourceLibraryMode; nativeUpgrade?: { installationId: string; recommendation: ProjectResourceImportSelection }; resource?: { kind: ResourceLibraryResourceKind; id: string }; sync?: { installedCharacterId: string; previous: Project; context?: ResourceLibrarySyncContext } };
}

function canShareAssetIdentity(project: Project, sourceProject: Project, publication: SelectionSession['library'], source: Asset, target: Asset) {
  // Image provenance is part of its identity even before any owner notes
  // exist. Identical pixels do not identify the same original work.
  if (source.kind === 'image' && target.kind === 'image') {
    const origin = imageSourceIdentity(sourceProject.id, source), copied = imageSourceIdentity(project.id, target);
    if (!origin || !copied || origin.projectId !== copied.projectId || origin.assetId !== copied.assetId || origin.version !== copied.version) return false;
  }
  const installed = project.libraryInstallations?.find(row => row.targetId === target.id && row.kind === target.kind);
  const direct = publication?.resource?.id === source.id &&
    (publication.resource.kind === 'audio' || publication.resource.kind === 'image');
  if (!direct) return !installed;
  // Identical bytes only qualify for the same installed relationship. In
  // particular, a following A and a frozen B must not share an editable asset ID.
  return installed?.entryId === publication.entryId && installed.versionId === publication.versionId &&
    installed.sourceId === source.id && installed.mode === (publication.mode ?? DEFAULT_RESOURCE_LIBRARY_MODE);
}

interface PreflightSourceAsset {
  sourceAsset: Asset;
  sourcePath: string;
  sha256: string;
  extension: AssetFileExtension;
}

interface ServiceErrorDetails extends ErrorOptions {
  currentProject?: Project;
  currentRevision?: number;
  residualPaths?: readonly string[];
}

export class ProjectResourceImportServiceError extends Error {
  readonly currentProject?: Project;
  readonly currentRevision?: number;
  readonly residualPaths: readonly string[];

  constructor(
    readonly code: ProjectResourceImportErrorCode,
    readonly projectRoot: string,
    message: string,
    details: ServiceErrorDetails = {},
  ) {
    super(message, { cause: details.cause });
    this.name = 'ProjectResourceImportServiceError';
    this.currentProject = details.currentProject;
    this.currentRevision = details.currentRevision;
    this.residualPaths = details.residualPaths ?? [];
  }
}

export class ProjectResourceImportService {
  private readonly projectService: ProjectService;
  private readonly appearanceTransactions: ProjectResourceImportServiceOptions['appearanceTransactions'];
  private readonly getCurrentProjectSnapshot: (
    projectRoot: string,
  ) => ProjectResourceImportSnapshot | null;
  private readonly fileSystem: AssetImportFileSystemService;
  private readonly hashService: HashService;
  private readonly inspectionService: MediaInspectionService;
  private readonly pathService: PathService;
  private readonly createId: () => string;
  private readonly now: () => Date;
  private readonly selections = new Map<string, SelectionSession>();
  /** Keep the trusted selection through uncertain disk settlement, even if its picker token expires. */
  private settlingAppearance: { operationId: string; session: SelectionSession } | undefined;

  constructor(options: ProjectResourceImportServiceOptions) {
    this.projectService = options.projectService;
    this.appearanceTransactions = options.appearanceTransactions;
    this.getCurrentProjectSnapshot = options.getCurrentProjectSnapshot;
    this.fileSystem = options.fileSystem ?? new AssetImportFileSystemService();
    this.hashService = options.hashService ?? new HashService();
    this.inspectionService =
      options.inspectionService ?? new MediaInspectionService();
    this.pathService = options.pathService ?? new PathService();
    this.createId = options.createId ?? randomUUID;
    this.now = options.now ?? (() => new Date());
  }

  async selectSourceProject(
    rawRequest: ProjectResourceImportChooseRequest,
    rawSourceRoot: string,
    includeActions = false,
    includeWholeShots = false,
    library?: SelectionSession['library'],
    historicalFlashback?: SelectionSession['historicalFlashback'],
  ): Promise<ProjectResourceImportChooseResponse> {
    const request = ProjectResourceImportChooseRequestSchema.parse(rawRequest);
    const targetRoot = this.pathService.resolve(request.projectRoot);
    let sourceRoot: string;
    let targetRealRoot: string;
    try {
      sourceRoot = this.pathService.resolve(rawSourceRoot);
      const [realTargetRoot, realSourceRoot] = await Promise.all([
        realpath(targetRoot),
        realpath(sourceRoot),
      ]);
      if (this.pathService.same(realTargetRoot, realSourceRoot)) {
        throw this.error(
          'PROJECT_RESOURCE_SOURCE_EQUALS_TARGET',
          targetRoot,
          '当前项目不能作为导入来源。',
        );
      }
      // Pin the same canonical directory as series provenance, even through a Windows alias.
      sourceRoot = realSourceRoot;
      targetRealRoot = realTargetRoot;
    } catch (error) {
      if (error instanceof ProjectResourceImportServiceError) throw error;
      throw this.error(
        'PROJECT_RESOURCE_SOURCE_INVALID',
        targetRoot,
        '无法读取所选项目。请选择可用的 Panda Stage 项目文件夹。',
        { cause: error },
      );
    }

    const target = this.assertTargetSnapshot(
      targetRoot,
      request.project,
      request.baseRevision,
      request.openInstanceId,
    );

    let sourceProject: Project;
    try {
      sourceProject = (await this.projectService.openReadOnly(sourceRoot)).project;
      if (library?.reviewedDigest && reviewedLibraryProjectDigest(sourceProject) !== library.reviewedDigest)
        throw new Error('已认可的角色包结构已变化。');
    } catch (error) {
      throw this.error(
        'PROJECT_RESOURCE_SOURCE_INVALID',
        targetRoot,
        '无法读取所选项目，或项目版本/引用格式不受支持。',
        { cause: error },
      );
    }

    if (historicalFlashback) {
      if (!projectsEqual(sourceProject,historicalFlashback.original) || !await historicalFlashback.authorize())
        throw this.error('PROJECT_RESOURCE_SELECTION_STALE', targetRoot, '回忆来源已变或不再获准。');
      sourceProject=historicalFlashback.projection;
    }
    const options = buildProjectResourceImportCatalog(
      sourceProject, target.project, includeActions, includeWholeShots,
    ).filter(item => historicalFlashback ? item.kind === historicalFlashback.selection.kind && item.id === historicalFlashback.selection.id : library?.resource ? item.kind === library.resource.kind && item.id === library.resource.id
      : !library?.sync || item.kind === 'character' && item.id === library.characterId);
    if (historicalFlashback) {
      const closure=collectProjectResourceClosure(sourceProject,[historicalFlashback.selection]);
      const missing:string[]=[...closure.issues];
      if(closure.assets.length>256)missing.push('回忆造型依赖过多，请缩小片段。');
      else for(const asset of closure.assets){
        try{await this.preflightSourceAssets(sourceRoot,[asset],targetRoot);}
        catch{missing.push(`${asset.name}：缺失、损坏或版本不符`);}
      }
      try{assertLibraryImageTransfer(historicalFlashback.original,closure.assets);}catch(error){missing.push(error instanceof Error?error.message:'旧造型转交受限。');}
      if(missing.length)for(const option of options){option.supported=false;option.reason=missing.slice(0,10).join('；').slice(0,500);}
      if(!await historicalFlashback.authorize())throw this.error('PROJECT_RESOURCE_SELECTION_STALE',targetRoot,'回忆来源许可已变。');
    }
    this.pruneSelections();
    while (this.selections.size >= MAX_ACTIVE_SELECTIONS) {
      const oldest = this.selections.keys().next().value;
      if (!oldest) break;
      this.selections.delete(oldest);
    }
    const sourceToken = this.createUniqueId(new Set());
    const used = request.forAppearance ? collectProjectUuidValues(target.project) : new Set<string>();
    const appearanceImages = new Map<string, { preview: ImageAsset; original: ImageAsset }>();
    const byOriginal = new Map<string, string>();
    if (request.forAppearance) for (const original of sourceProject.assets) {
      if (original.kind !== 'image' || !original.sha256 ||
        (original.mimeType !== 'image/png' && original.mimeType !== 'image/jpeg')) continue;
      const id = this.createUniqueId(used);
      used.add(id);
      byOriginal.set(original.id, id);
      appearanceImages.set(id, { original, preview: { ...original, id,
        relativePath: `assets/appearance-${id}.${original.mimeType === 'image/png' ? 'png' : 'jpg'}` } });
    }
    const appearanceRigs = new Map<string, BorrowedRig>();
    if (request.forAppearance) for (const original of sourceProject.characters) {
      if (original.mode !== 'adaptive-parts') continue;
      const donor = resolveEffectiveRig(original, {});
      if (donor.vectorSkins?.length || donor.parts.some(part => {
        const visual = resolveCharacterPartVisualSource(part);
        return visual.kind !== 'image' || !byOriginal.has(visual.assetId);
      })) continue;
      appearanceRigs.set(original.id, remapBorrowedRigAssets({
        parts: donor.parts, bones: donor.bones, sourceRootTransform: donor.sourceRootTransform,
      }, id => byOriginal.get(id)!));
    }
    const session: SelectionSession = {
      sourceToken,
      createdAt: this.now().getTime(),
      targetRoot,
      targetRealRoot,
      targetProject: target.project,
      targetRevision: target.revision,
      targetOpenInstanceId: request.openInstanceId ?? target.openInstanceId ?? null,
      sourceRoot,
      sourceProject,
      sourceProjectName: sourceProject.name,
      ...(library ? { library } : {}),
      ...(historicalFlashback ? { historicalFlashback } : {}),
      options,
      ...(request.forAppearance ? { appearanceImages, appearanceRigs } : {}),
    };
    this.selections.set(sourceToken, session);

    return ProjectResourceImportChooseResponseSchema.parse({
      ok: true,
      status: 'selected',
      sourceToken,
      sourceProjectName: session.sourceProjectName,
      items: options,
      ...(session.library?.resource && session.library.resource.kind !== 'character' ? { preferVerifiedAssetReuse: true } : {}),
      ...(session.library?.nativeUpgrade ? { recommendedResource: session.library.nativeUpgrade.recommendation } : {}),
      ...(request.forAppearance ? {
        appearanceImages: [...appearanceImages.values()].map(row => row.preview),
        appearanceRoles: sourceProject.characters.flatMap(character => {
          if (character.mode === 'composite') return [];
          const whole = character.mode === 'single-image' && character.baseAssetId ? byOriginal.get(character.baseAssetId) : undefined;
          const parts = character.mode === 'adaptive-parts' ? character.parts.flatMap(part => {
            const visual = resolveCharacterPartVisualSource(part);
            const id = visual.kind === 'image' ? byOriginal.get(visual.assetId) : undefined;
            return id ? [{ semanticId: part.source.sourceId, imageId: id }] : [];
          }) : [];
          const rig = appearanceRigs.get(character.id);
          return whole || parts.length || rig ? [{ id: character.id, name: character.name, ...(whole ? { whole } : {}),
            ...(rig ? { rig } : {}), parts }] : [];
        }),
      } : {}),
    });
  }

  /** Opens only the current saved project or a previously approved source-root selection. */
  async readSavedCameraBorrowSource(projectRoot: string, sourceToken?: string, videoAssetId?: string): Promise<Project> {
    const root = this.pathService.resolve(projectRoot);
    if (!sourceToken) {
      const source = (await this.projectService.openReadOnly(root)).project;
      if (videoAssetId) {
        const video = source.assets.find(row => row.kind === 'video' && row.id === videoAssetId);
        const path = video && await resolveProjectAssetPath(root, video.relativePath);
        if (!path || !video?.sha256 || (await this.hashService.hashFile(path)).hex !== video.sha256) {
          throw new Error('参考片已缺失或换版，请重新导入核对后再借用。');
        }
      }
      return source;
    }
    const session = this.getSelection(sourceToken);
    if (!session || session.appearanceImages || session.library || session.historicalFlashback || !this.pathService.same(session.targetRoot, root)) {
      throw new Error('摄影来源选择已失效，请重新选择原工程。');
    }
    this.assertTargetSnapshot(root, session.targetProject, session.targetRevision, session.targetOpenInstanceId ?? undefined);
    const source = (await this.projectService.openReadOnly(session.sourceRoot)).project;
    if (source.id !== session.sourceProject.id || this.getSelection(sourceToken) !== session) {
      throw new Error('原工程身份已变更，请重新选择。');
    }
    this.assertTargetSnapshot(root, session.targetProject, session.targetRevision, session.targetOpenInstanceId ?? undefined);
    return source;
  }

  async readResourceVisual(request: ProjectResourceImportVisualRequest): Promise<ProjectResourceImportVisualResponse> {
    const target = this.pathService.resolve(request.projectRoot);
    const session = this.getSelection(request.sourceToken);
    const unavailable = (message: string): ProjectResourceImportVisualResponse => ({ ok: false, message });
    if (!session || session.appearanceImages || session.historicalFlashback || !this.pathService.same(session.targetRoot, target)) {
      return unavailable('来源选择已失效，请重新选择。');
    }
    this.assertTargetSnapshot(target, session.targetProject, session.targetRevision, session.targetOpenInstanceId ?? undefined);
    const option = session.options.find(({ id, kind }) => id === request.resource.id && kind === request.resource.kind);
    if (!option) return unavailable('该资源不在当前来源目录中。');

    const closure = collectProjectResourceClosure(session.sourceProject, [request.resource]);
    const character = option.kind === 'character' ? session.sourceProject.characters.find(({ id }) => id === option.id) : undefined;
    const animation = option.kind === 'animation'
      ? session.sourceProject.animations.find(({ id }) => id === option.id) : undefined;
    // The source's persisted first frame is the same image used by P2 for
    // frame animation covers. A native Graphic may need live vector assembly;
    // its underlying bitmap remains an explicitly labelled dependency.
    const animationCover = animation && option.kind === 'animation' && option.animationKind !== 'fla-graphic'
      ? animation.frames[0] : undefined;
    const directId = option.kind === 'image' ? option.id
      : character?.mode === 'single-image' ? character.baseAssetId : animationCover?.assetId;
    const directImage = closure.assets.find((asset) => asset.id === directId && asset.kind === 'image' && (!animationCover || asset.sha256 === animationCover.sha256));
    const image = directImage ??
      closure.assets.find((asset) => asset.kind === 'image' && Boolean(asset.sha256));
    if (!image?.sha256 || image.kind !== 'image') return unavailable('没有可安全读取的来源图像。');

    const reader = new AssetCanvasImageService({ getCurrentProjectSnapshot: () => ({ project: session.sourceProject }),
      inspectionService: this.inspectionService });
    const result = await reader.read({ projectRoot: session.sourceRoot, assetId: image.id, sha256: image.sha256 });
    if (this.getSelection(request.sourceToken) !== session) return unavailable('来源选择已失效，请重新选择。');
    this.assertTargetSnapshot(target, session.targetProject, session.targetRevision, session.targetOpenInstanceId ?? undefined);
    if (!result.ok) return unavailable('无法读取或核对来源图像。');
    const parsed = ProjectResourceImportVisualResponseSchema.safeParse({
      ok: true, bytes: result.bytes, mimeType: result.mimeType,
      visual: directImage ? 'direct' : 'dependency',
    });
    return parsed.success ? parsed.data : unavailable('此图像不符合来源预览的大小或格式限制。');
  }

  private async continueSelection(
    session: SelectionSession,
    operation: ProjectResourceImportOperation,
  ): Promise<ProjectResourceImportContinuation | undefined> {
    if (session.appearanceImages || session.library?.sync || session.library?.resource || this.now().getTime() - session.createdAt > SELECTION_TTL_MS) return;
    const source = (await this.projectService.openReadOnly(session.sourceRoot)).project;
    if (!projectsEqual(source, session.sourceProject)) return;
    const tracked = this.getCurrentProjectSnapshot(operation.projectRoot);
    if (!tracked || tracked.project.id !== operation.projectId ||
        (session.targetOpenInstanceId !== null && tracked.openInstanceId !== session.targetOpenInstanceId) ||
        (tracked.revision !== operation.savedRevision && tracked.revision !== operation.baseRevision)) return;
    const sourceToken = this.createUniqueId(new Set([...this.selections.keys(), session.sourceToken]));
    const items = buildProjectResourceImportCatalog(source, operation.project,
      session.options.some(item => ['character-action', 'character-pose', 'character-skin'].includes(item.kind)),
      session.options.some(item => item.kind === 'whole-shot'));
    const continuation = ProjectResourceImportContinuationSchema.parse({ sourceToken, items, sourceProjectName: session.sourceProjectName });
    this.pruneSelections();
    while (this.selections.size >= MAX_ACTIVE_SELECTIONS) {
      const oldest = this.selections.keys().next().value;
      if (!oldest) break;
      this.selections.delete(oldest);
    }
    this.selections.set(sourceToken, {
      ...session, sourceToken, sourceProject: source, options: items, createdAt: this.now().getTime(),
      targetProject: operation.project, targetRevision: operation.savedRevision,
    });
    return continuation;
  }

  private appearanceSession(projectRoot: string, sourceToken: string): SelectionSession {
    const targetRoot = this.pathService.resolve(projectRoot);
    const session = this.getSelection(sourceToken);
    if (!session?.appearanceImages || !this.pathService.same(session.targetRoot, targetRoot)) {
      throw new Error('换源来源已过期，请重新选择项目。');
    }
    return session;
  }

  async readAppearanceImage(request: ExternalAppearanceImageRequest): Promise<AssetCanvasImageReadResponse> {
    const session = this.appearanceSession(request.projectRoot, request.sourceToken);
    this.assertTargetSnapshot(session.targetRoot, session.targetProject, session.targetRevision, session.targetOpenInstanceId ?? undefined);
    const row = session.appearanceImages?.get(request.assetId);
    if (!row || request.sha256 !== row.original.sha256) {
      return { ok: false, error: { code: 'ASSET_CANVAS_IMAGE_ASSET_NOT_FOUND', message: '来源图像不在此次选择中。', assetId: request.assetId } };
    }
    const reader = new AssetCanvasImageService({ getCurrentProjectSnapshot: () => ({ project: session.sourceProject }),
      inspectionService: this.inspectionService });
    const result = await reader.read({ projectRoot: session.sourceRoot, assetId: row.original.id, sha256: request.sha256 });
    return result.ok ? { ...result, assetId: request.assetId } : { ...result, error: { ...result.error, assetId: request.assetId } };
  }

  private appearanceCandidate(session: SelectionSession, request: ExternalAppearancePlanRequest) {
    const rowIds = new Set([
      ...request.input.choices.map(({ assetId }) => assetId),
      ...Object.values(request.input.legacyFaceChoices ?? {}).filter(id => id !== 'default'),
    ]);
    const rig = request.input.rigDonorId ? session.appearanceRigs?.get(request.input.rigDonorId) : undefined;
    if (request.input.rigDonorId && !rig) throw new Error('此来源没有可借用的完整图片骨骼。');
    for (const part of rig?.parts ?? []) {
      const visual = resolveCharacterPartVisualSource(part);
      if (visual.kind === 'image') rowIds.add(visual.assetId);
    }
    const rows = [...(session.appearanceImages?.values() ?? [])].filter(row => rowIds.has(row.preview.id));
    if (!rows.length) throw new Error('没有选择来源工程的图片。');
    const project = { ...request.project, assets: [...request.project.assets, ...rows.map(row => row.preview)] };
    return { rows, rig, project, plan: planCharacterAppearance(project, request.input, undefined, rig) };
  }

  planExternalAppearance(request: ExternalAppearancePlanRequest): ExternalAppearancePlanResponse {
    try {
      const session = this.appearanceSession(request.projectRoot, request.sourceToken);
      this.assertTargetSnapshot(session.targetRoot, request.project, request.baseRevision, request.openInstanceId);
      const { project: candidateBase, plan } = this.appearanceCandidate(session, request);
      const { project, skippedLayers, ...summary } = plan;
      return { ok: true, ...summary, legacyFaces: summary.legacyFaces.map(face => ({ ...face, labels: [...face.labels] })),
        shotIds: [...summary.shotIds], layerIds: [...summary.layerIds],
        ...(skippedLayers ? { skippedLayers: [...skippedLayers] } : {}), hasChanges: project !== candidateBase };
    } catch (error) { return { ok: false, message: error instanceof Error ? error.message : '无法预演跨项目换源。' }; }
  }

  async applyExternalAppearance(request: ExternalAppearanceApplyRequest): Promise<ExternalAppearanceApplyResponse> {
    const transactions = this.appearanceTransactions;
    if (!transactions) return { ok: false, message: '此环境不支持跨项目换源。' };
    try {
      const pending = this.settlingAppearance;
      if (pending && (pending.operationId !== request.operationId || pending.session.sourceToken !== request.sourceToken)) {
        return { ok: false, message: '另一次换源正在结算，请先查询它的结果。' };
      }
      const session = pending?.session ?? this.appearanceSession(request.projectRoot, request.sourceToken);
      if (!this.pathService.same(session.targetRoot, this.pathService.resolve(request.projectRoot))) {
        throw new Error('换源工程会话不匹配。');
      }
      const { plan, project: candidateBase, rows, rig } = this.appearanceCandidate(session, request);
      assertCharacterAppearanceConfirmed(plan);
      const current = (root: string) => {
        const snapshot = this.getCurrentProjectSnapshot(root);
        if (!snapshot || snapshot.openInstanceId == null) return null;
        return { ...snapshot, openInstanceId: snapshot.openInstanceId };
      };
      let expected: Project | undefined;
      const hasCommit = (project: Project) => !!expected && projectsEqual(project, expected);
      this.settlingAppearance = { session, operationId: request.operationId };
      const response = await commitTrackedGenesisProject(request, this.projectService, current,
        transactions.getSavedProject, transactions.settleRecoveredSave, {
          identity: [request.sourceToken, request.input],
          hasCommit,
          success: project => ({ ok: true as const, project, savedRevision: request.baseRevision + 1, operationId: request.operationId }),
          create: async settleRecoveredSave => {
            this.assertTargetSnapshot(session.targetRoot, request.project, request.baseRevision, request.openInstanceId);
            if (candidateBase === plan.project) return { ok: false, message: '所选出场没有可更新的外观。' };
            const fresh = (await this.projectService.openReadOnly(session.sourceRoot)).project;
            if (!projectsEqual(fresh, session.sourceProject)) throw new Error('来源工程已改变，请重新选择。');
            const selected = rows.filter(row => scanAssetReferences(plan.project, row.preview.id).length > 0);
            const files = await this.preflightSourceAssets(session.sourceRoot, selected.map(row => row.original), session.targetRoot);
            if (files.some((file, index) => file.sha256 !== selected[index]?.original.sha256)) {
              throw new Error('来源图片已变化，请重新选择。');
            }
            const imageSourceOrigins = selected.map(({ original }) => {
              const origin = imageSourceIdentity(session.sourceProject.id, original);
              if (!origin) throw new Error('来源图片缺少可核实的版本，未换源。');
              return origin;
            });
            // Existing project choices and target hashes are verified before staging.
            const local = new Set([...request.input.choices.map(({ assetId }) => assetId),
              ...Object.values(request.input.legacyFaceChoices ?? {}).filter(id => id !== 'default')]);
            for (const row of rows) local.delete(row.preview.id);
            const localReader = new AssetCanvasImageService({ getCurrentProjectSnapshot: () => ({ project: request.project }),
              inspectionService: this.inspectionService });
            for (const id of local) {
              const source = request.project.assets.find(asset => asset.id === id);
              if (source?.kind !== 'image' || !source.sha256 ||
                !(await localReader.read({ projectRoot: session.targetRoot, assetId: id, sha256: source.sha256 })).ok) {
                throw new Error('无法读取当前项目的替换图片，请重新选择。');
              }
            }
            const result = await transactions.importer.importCandidates({
              projectRoot: session.targetRoot, project: request.project, baseRevision: request.baseRevision,
              candidates: files.map((file, index) => ({ sourcePath: file.sourcePath, declaredMimeType: selected[index]!.original.mimeType })),
            }, {
              openInstanceId: request.openInstanceId, operationId: request.operationId,
              imageHashes: new Set(files.map(file => file.sha256)), imageSourceOrigins, hasCommitted: hasCommit, settleRecoveredSave,
              apply: (project, imports) => {
                const remap = new Map<string, string>();
                selected.forEach(({ preview, original }, index) => {
                  const result = imports[index];
                  if ((result?.status !== 'imported' && result?.status !== 'duplicate') || result.asset?.kind !== 'image' ||
                      result.asset.sha256 !== original.sha256 || result.asset.width !== original.width || result.asset.height !== original.height ||
                      !canShareAssetIdentity(project, session.sourceProject, undefined, original, result.asset)) {
                    throw new Error('来源图片的实际内容与预演不符，未换源。');
                  }
                  remap.set(preview.id, result.asset.id);
                });
                const input = request.input;
                const converted = { ...input, choices: input.choices.map(choice => ({ ...choice, assetId: remap.get(choice.assetId) ?? choice.assetId })),
                  legacyFaceChoices: Object.fromEntries(Object.entries(input.legacyFaceChoices ?? {}).map(([id, asset]) => [id, remap.get(asset) ?? asset])) };
                const final = planCharacterAppearance(project, converted, undefined, rig && remapBorrowedRigAssets(rig, id => remap.get(id) ?? id));
                assertCharacterAppearanceConfirmed(final);
                expected = final.project;
                return final.project;
              },
            });
            return result.projectChanged ? result.project : { ok: false, message: '未产生需要保存的换源。' };
          },
        });
      if (response.ok || !response.uncertain) this.settlingAppearance = undefined;
      return response;
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : '跨项目换源未完成。',
        ...(request.checkOnly ? { uncertain: true } : {}) };
    }
  }

  /**
   * Read-only preview of selected items and their forward dependency closure.
   * Performs zero disk writes.
   */
  previewImport(
    rawRequest: ProjectResourceImportPreviewRequest,
  ): ProjectResourceImportPreviewResponse {
    const request = ProjectResourceImportPreviewRequestSchema.parse(rawRequest);
    const requestedRoot = this.pathService.resolve(request.projectRoot);
    const session = this.getSelection(request.sourceToken);
    this.assertSelectionRoot(session, requestedRoot);
    // Snapshot lookup and receipts use the selected editor root; disk writes use the pinned physical root.
    const targetRoot = session.historicalFlashback ? session.targetRoot : requestedRoot;
    const target = this.assertTargetSnapshot(
      targetRoot,
      request.project,
      request.baseRevision,
      request.openInstanceId ?? session.targetOpenInstanceId ?? undefined,
    );
    if (session.library?.sync) {
      const preview = previewResourceLibraryCharacterSync(target.project, session.library.sync.installedCharacterId,
        session.library.sync.previous, session.sourceProject, session.library.sync.context);
      if (preview.mode !== 'follow') throw this.error('PROJECT_RESOURCE_SELECTION_UNSUPPORTED', targetRoot, '只有跟随来源的角色可以同步。');
    }
    if (session.historicalFlashback) {
      this.resolveSelection(session, request.resources);
      if (request.reuseDefinitions?.length) throw this.error('PROJECT_RESOURCE_SELECTION_UNSUPPORTED', targetRoot, '回忆镜头须独立复制角色与动作。');
    }
    const plan = buildProjectResourceImportPreview(
      session.sourceProject,
      target.project,
      request.resources,
      request.reuseIdenticalAssets ?? Boolean(session.library?.resource && session.library.resource.kind !== 'character'),
      request.reuseDefinitions ?? [],
      (source, candidate) => canShareAssetIdentity(target.project, session.sourceProject, session.library, source, candidate),
      !session.library && !session.historicalFlashback && request.resources.length === 1 && request.resources[0]?.kind === 'character-action',
    );
    return ProjectResourceImportPreviewResponseSchema.parse({
      ok: true,
      ...plan,
    });
  }

  async importResources(
    rawRequest: ProjectResourceImportApplyRequest,
  ): Promise<ProjectResourceImportOperation> {
    const request = ProjectResourceImportApplyRequestSchema.parse(rawRequest);
    const requestedRoot = this.pathService.resolve(request.projectRoot);
    const session = this.getSelection(request.sourceToken);
    this.assertSelectionRoot(session, requestedRoot);
    // Snapshot lookup and receipts use the selected editor root; disk writes use the pinned physical root.
    const targetRoot = session.historicalFlashback ? session.targetRoot : requestedRoot;
    if ((request.expectedSourceProjectId && request.expectedSourceProjectId !== session.sourceProject.id) ||
        (request.expectedSourceRoot && !this.pathService.same(request.expectedSourceRoot, session.sourceRoot)) ||
        (request.expectedSourceUpdatedAt && request.expectedSourceUpdatedAt !== session.sourceProject.updatedAt)) {
      throw this.error('PROJECT_RESOURCE_SELECTION_STALE', targetRoot,
        '所选来源令牌与历史表演的来源工程不匹配，请重新定位。');
    }
    const provenance = request.expectedSourceProjectId ? {
      sourceProjectId: session.sourceProject.id,
      sourceProjectUpdatedAt: session.sourceProject.updatedAt,
    } : {};
    if (
      request.baseRevision !== session.targetRevision ||
      (request.openInstanceId !== undefined && session.targetOpenInstanceId !== null && request.openInstanceId !== session.targetOpenInstanceId) ||
      request.project.id !== session.targetProject.id ||
      !projectsEqual(request.project, session.targetProject)
    ) {
      throw this.error(
        'PROJECT_RESOURCE_TARGET_STALE',
        targetRoot,
        '目标项目在选择来源后已发生变化，请重新开始导入。',
      );
    }

    this.assertTargetSnapshot(
      targetRoot,
      request.project,
      request.baseRevision,
      request.openInstanceId ?? session.targetOpenInstanceId ?? undefined,
    );

    let latestSource: Project;
    try {
      latestSource = (await this.projectService.openReadOnly(session.sourceRoot))
        .project;
    } catch (error) {
      throw this.error(
        'PROJECT_RESOURCE_SOURCE_INVALID',
        targetRoot,
        '来源项目已不可用或内容无法读取，请重新选择来源项目。',
        { cause: error },
      );
    }
    if (session.historicalFlashback && (!await session.historicalFlashback.authorize() || request.reuseDefinitions?.length))
      throw this.error('PROJECT_RESOURCE_SELECTION_STALE',targetRoot,'回忆来源不再获准，或试图共用当前造型。');
    if (!projectsEqual(latestSource, session.historicalFlashback?.original ?? session.sourceProject)) {
      throw this.error(
        'PROJECT_RESOURCE_SELECTION_STALE',
        targetRoot,
        '来源项目在选择后已发生变化，请重新选择来源项目。',
      );
    }

    const selected = this.resolveSelection(session, request.resources);
    if (session.library?.sync && (selected.length !== 1 || selected[0]?.kind !== 'character' ||
        selected[0]?.id !== session.library.characterId || request.reuseDefinitions?.length)) {
      throw this.error('PROJECT_RESOURCE_SELECTION_UNSUPPORTED', targetRoot, '同步只能使用已选定的角色和版本，不复用其他角色定义。');
    }
    const closure = collectProjectResourceClosure(session.sourceProject, selected);
    if (closure.issues.length > 0) {
      throw this.error(
        'PROJECT_RESOURCE_SELECTION_UNSUPPORTED',
        targetRoot,
        closure.issues.slice(0, 6).join('；'),
      );
    }
    if(session.historicalFlashback)assertLibraryImageTransfer(session.historicalFlashback.original,closure.assets);
    const preflight = await this.preflightSourceAssets(
      session.sourceRoot,
      closure.assets,
      targetRoot,
    );

    const copiedPaths: string[] = [];
    // Never dereference a movable editor alias for copy/save/rollback.
    // Keep its spelling exclusively for the live snapshot and receipt.
    const transactionRoot = session.historicalFlashback ? session.targetRealRoot : targetRoot;

    try {
      const operation = await this.projectService.transact(
        transactionRoot,
        async (transaction) => {
          this.assertSelectionRoot(session, requestedRoot);
          const current = this.assertTargetSnapshot(
            targetRoot,
            request.project,
            request.baseRevision,
            request.openInstanceId ?? session.targetOpenInstanceId ?? undefined,
          );
          if (transaction.existingDocument.project.id !== current.project.id) {
            throw this.error(
              'PROJECT_RESOURCE_TARGET_STALE',
              targetRoot,
              '目标项目身份已变化，导入已取消。',
            );
          }

          const usedIds = new Set([
            ...collectProjectUuidValues(current.project),
            ...collectProjectUuidValues(session.sourceProject),
          ]);          const occupiedFileNames = new Set(
            current.project.assets.map((asset) =>
              path.basename(asset.relativePath).toLocaleLowerCase('en-US'),
            ),
          );

          // Verify explicit definition reuse choices against both live JSON
          // semantics AND actual on-disk target asset files (never hashing
          // unrelated files in the target project).
          // Template clips and attachments reference their characters' internal
          // part/expression/action identities, so only those characters are
          // forced to copy; unrelated character reuse in the batch stays valid.
          const templateCharacterIds = new Set(closure.templateCharacterIds);
          const requestedReuseDefinitions = (
            request.reuseDefinitions ?? []
          ).filter(
            (choice) =>
              !(
                choice.kind === 'character' &&
                templateCharacterIds.has(choice.sourceId)
              ),
          );

          let reusePlan: ResolvedDefinitionReusePlan = {
            reusedAnimations: new Map(),
            reusedCharacters: new Map(),
            rejectedChoices: [],
          };
          if (requestedReuseDefinitions.length > 0) {
            const initialAnalysis = analyzeProjectResourceReuse({
              sourceProject: session.sourceProject,
              targetProject: current.project,
              closure,
            });
            const preflightByAssetId = new Map(
              preflight.map((item) => [item.sourceAsset.id, item]),
            );
            const targetAssetsById = new Map(
              current.project.assets.map((asset) => [asset.id, asset]),
            );
            const verifiedAssetMatches = new Map<string, Set<string>>();
            const checkedPairKeys = new Set<string>();

            for (const choice of requestedReuseDefinitions) {
              const pairKey = `${choice.kind}:${choice.sourceId}:${choice.targetId}`;
              const requiredPairs =
                initialAnalysis.requiredTargetAssetPairsByCandidate.get(pairKey) ??
                [];
              for (const { sourceAssetId, targetAssetId } of requiredPairs) {
                const assetPairKey = `${sourceAssetId}:${targetAssetId}`;
                if (checkedPairKeys.has(assetPairKey)) continue;
                checkedPairKeys.add(assetPairKey);
                const preflightItem = preflightByAssetId.get(sourceAssetId);
                const targetAsset = targetAssetsById.get(targetAssetId);
                if (!preflightItem || !targetAsset) continue;
                const ok = await this.verifyReusableTargetAsset(
                  transaction.projectRoot,
                  targetAsset,
                  preflightItem.sha256,
                  preflightItem.sourceAsset,
                );
                if (ok) {
                  const set =
                    verifiedAssetMatches.get(sourceAssetId) ?? new Set<string>();
                  set.add(targetAssetId);
                  verifiedAssetMatches.set(sourceAssetId, set);
                }
              }
            }

            const verifiedAnalysis = analyzeProjectResourceReuse({
              sourceProject: session.sourceProject,
              targetProject: current.project,
              closure,
              verifiedAssetMatches,
            });
            reusePlan = resolveDefinitionReusePlan(
              verifiedAnalysis,
              requestedReuseDefinitions,
              closure,
              current.project,
            );
          }

          const effectiveScope = collectEffectiveImportScope(
            session.sourceProject,
            selected,
            closure,
            reusePlan.reusedAnimations,
            reusePlan.reusedCharacters,
          );
          const effectiveAssetIds = new Set(
            effectiveScope.assetsToTransfer.map((asset) => asset.id),
          );
          const effectivePreflight = preflight.filter((item) =>
            effectiveAssetIds.has(item.sourceAsset.id),
          );

          const plannedAssets: PlannedAssetTransfer[] = [];
          const degradedAssetTargetIds = new Set<string>();
          const filesToCopy: Array<{
            sourcePath: string;
            fileName: string;
            sha256: string;
            assetName: string;
          }> = [];

          for (const item of effectivePreflight) {
            let reusable: Asset | null = null;
            let verificationFailed = false;
            if (request.reuseIdenticalAssets ?? Boolean(session.library?.resource && session.library.resource.kind !== 'character')) {
              const candidates = findProvablyReusableTargetAssets(
                current.project,
                item.sourceAsset,
                item.sha256,
              );
              for (const candidateAsset of candidates) {
                if (!canShareAssetIdentity(current.project, session.sourceProject, session.library, item.sourceAsset, candidateAsset)) continue;
                const verified = await this.verifyReusableTargetAsset(
                  transaction.projectRoot,
                  candidateAsset,
                  item.sha256,
                  item.sourceAsset,
                );
                if (verified) {
                  reusable = candidateAsset;
                  break;
                }
                verificationFailed = true;
              }
            }

            if (reusable) {
              plannedAssets.push({
                sourceAsset: item.sourceAsset,
                targetId: reusable.id,
                reused: true,
                targetRelativePath: reusable.relativePath,
                sha256: item.sha256,
              });
              continue;
            }

            const targetId = this.createUniqueId(usedIds);
            // Count a source transfer once, not every rejected candidate. A
            // later verified alternative is genuine reuse, not a degradation.
            if (verificationFailed) degradedAssetTargetIds.add(targetId);
            const preferredName = sanitizeAssetFileName(
              path.basename(item.sourceAsset.relativePath),
              item.extension,
            );
            const targetFileName = await allocateAssetTargetName(
              this.fileSystem,
              transaction.projectRoot,
              preferredName,
              item.sha256,
              occupiedFileNames,
            );
            occupiedFileNames.add(targetFileName.toLocaleLowerCase('en-US'));
            plannedAssets.push({
              sourceAsset: item.sourceAsset,
              targetId,
              reused: false,
              targetRelativePath: `assets/${targetFileName}`,
              sha256: item.sha256,
            });
            filesToCopy.push({
              sourcePath: item.sourcePath,
              fileName: targetFileName,
              sha256: item.sha256,
              assetName: item.sourceAsset.name,
            });
          }

          // Validate candidate Project BEFORE copying any files so schema/reference
          // errors fail cleanly with zero filesystem writes.
          const candidate = buildImportedProjectCandidate({
            targetProject: current.project,
            sourceProject: session.sourceProject,
            closure,
            plannedAssets,
            createId: this.createId,
            updatedAtIso: this.now().toISOString(),
            reusedAnimations: reusePlan.reusedAnimations,
            reusedCharacters: reusePlan.reusedCharacters,
            selections: selected,
            trackBorrowedActions: !session.library && !session.historicalFlashback && selected.length === 1 && selected[0]?.kind === 'character-action',
          });

          // The generic borrower fingerprints the imported definition. This
          // is a deliberately cropped definition, so stamp the actual approved
          // source from the trusted original snapshot and its exact occurrence.
          const historical=session.historicalFlashback;
          if(historical?.selection.kind==='character-action'){
            const selection=historical.selection;
            const owner=historical.original.characters.find(row=>row.actions?.some(action=>action.id===selection.id));
            const originalAction=owner?.actions?.find(row=>row.id===selection.id);
            const imported=candidate.importedActions?.find(row=>row.sourceId===selection.id);
            if(!owner || !originalAction || !imported || imported.reused || !selection.actionTarget)
              throw new Error('无法核对独立旧动作的真实来源。');
            const binding=selection.actionTarget;
            candidate.project=ProjectSchema.parse({...candidate.project,characters:candidate.project.characters.map(actor=>
              actor.id!==imported.characterId?actor:{...actor,actions:actor.actions?.map(action=>{
                if(action.id!==imported.actionId)return action;
                if(!('kind' in action))throw new Error('回忆动作必须保留原生分件轨。');
                const captured={...action,captureSource:{projectId:historical.original.id,shotId:historical.occurrence.shotId,
                  layerId:historical.occurrence.layerId,mode:'range' as const,
                  startFrame:characterActionSourceFrameIndexForTimeMs(historical.occurrence.startMs),
                  endFrame:characterActionSourceFrameIndexForTimeMs(historical.occurrence.endMs)}};
                return {...captured,borrowedAction:{sourceProjectId:historical.original.id,sourceCharacterId:owner.id,sourceActionId:originalAction.id,
                  sourceProjectUpdatedAt:historical.original.updatedAt,sourceDefinitionHash:actionDefinitionHash(originalAction),
                  sourceOccurrence:historical.occurrence,targetProjectId:current.project.id,targetCharacterId:actor.id,targetActionId:action.id,
                  bindingHash:actionBindingHash(binding.partMap,binding.boneMap??{}),importedContentHash:borrowedActionContentHash(captured),
                }};
              })})});
          }
          let syncFiles: Set<string> | undefined;
          if (session.library?.sync) {
            const stagedCharacter = candidate.importedCharacters[0];
            if (!stagedCharacter) throw this.error('PROJECT_RESOURCE_SELECTION_UNSUPPORTED', targetRoot, '同步版本没有可用角色。');
            const updated = applyResourceLibraryCharacterSync(current.project, session.library.sync.previous, session.sourceProject,
              candidate.project, session.library.sync.installedCharacterId, stagedCharacter, session.library.sync.context);
            candidate.project = updated.project;
            const existing = new Set(current.project.assets.map(item => item.id));
            candidate.importedAssets = updated.project.assets.filter(asset => !existing.has(asset.id));
            syncFiles = new Set(candidate.importedAssets.map(asset => path.basename(asset.relativePath)));
            candidate.importedCharacters = [];
            candidate.importedAnimations = [];
            candidate.importedVoiceProfiles = [];
            candidate.reusedAssetIds = [];
            candidate.nameConflicts = [];
          } else if (session.library?.nativeUpgrade) {
            candidate.project = upgradeNativeLibraryDefinition(current.project, candidate, selected[0]!, session.library, session.library.nativeUpgrade.installationId, session.sourceProject);
          } else if (session.library?.resource && session.library.resource.kind !== 'character') {
            candidate.project = installNativeLibraryDefinition(current.project, candidate, session.library.resource.kind, selected[0]!, session.library, session.sourceProject);
          } else if (session.library && candidate.importedCharacters.length) {
            const { entryId, versionId, characterId, mode } = session.library;
            const installed = candidate.importedCharacters.map(character => character.importProvenance?.sourceDefinitionId === characterId
              ? { ...character, importProvenance: { ...character.importProvenance, library: { entryId, versionId, mode: mode ?? DEFAULT_RESOURCE_LIBRARY_MODE } } }
              : character);
            candidate.importedCharacters = installed;
            candidate.project = ProjectSchema.parse({ ...candidate.project, characters: candidate.project.characters.map(character =>
              installed.find(row => row.id === character.id) ?? character) });
          }

          // If every selected definition was reused with zero new assets or
          // definitions, avoid writing a no-op project revision to disk.
          if (candidate.project === current.project) {
            return {
              projectRoot: targetRoot,
              projectId: current.project.id,
              ...(request.openInstanceId !== undefined
                ? { openInstanceId: request.openInstanceId }
                : {}),
              project: current.project,
              baseRevision: request.baseRevision,
              savedRevision: request.baseRevision,
              sourceProjectName: session.sourceProjectName,
              ...provenance,
              importedAssets: candidate.importedAssets,
              reusedAssetIds: candidate.reusedAssetIds,
              degradedAssetReuseCount: 0,
              importedAnimations: candidate.importedAnimations,
              reusedAnimationIds: candidate.reusedAnimationIds,
              importedCharacters: candidate.importedCharacters,
              reusedCharacterIds: candidate.reusedCharacterIds,
              importedVoiceProfiles: candidate.importedVoiceProfiles,
              createdShotIds: candidate.createdShotIds,
              ...(candidate.shotTemplateResults.length ? { shotTemplateResults: candidate.shotTemplateResults } : {}),
              ...(candidate.compositionResults?.length ? { compositionResults: candidate.compositionResults } : {}),
            ...(candidate.wholeShotResults?.length ? { wholeShotResults: candidate.wholeShotResults } : {}),
              ...(candidate.importedAnimationSegmentIds?.length ? { importedAnimationSegmentIds: candidate.importedAnimationSegmentIds } : {}),
              ...(candidate.importedActions?.length ? { importedActions: candidate.importedActions } : {}),
              ...(candidate.importedMotionPresetIds?.length ? { importedMotionPresetIds: candidate.importedMotionPresetIds } : {}),
              ...(candidate.importedActionRecipeIds?.length ? { importedActionRecipeIds: candidate.importedActionRecipeIds } : {}),
              ...(candidate.importedShotTemplateIds?.length ? { importedShotTemplateIds: candidate.importedShotTemplateIds } : {}),
              nameConflicts: candidate.nameConflicts,
            };
          }

          for (const file of filesToCopy) {
            if (syncFiles && !syncFiles.has(file.fileName)) continue;
            const targetPath = await this.fileSystem.copyIntoAssetsAtomically(
              transaction.projectRoot,
              file.sourcePath,
              file.fileName,
            );
            copiedPaths.push(targetPath);
            const copiedHash = await this.hashService.hashFile(targetPath);
            if (copiedHash.hex !== file.sha256) {
              throw this.error(
                'PROJECT_RESOURCE_SOURCE_INVALID',
                targetRoot,
                `“${file.assetName}”复制时内容发生变化，请重新选择来源并预览导入。`,
              );
            }
          }

          if (session.historicalFlashback && !await session.historicalFlashback.authorize())
            throw this.error('PROJECT_RESOURCE_SELECTION_STALE', targetRoot, '保存前回忆来源已变或不再获准。');
          const savedRevision = request.baseRevision + 1;
          const document = await transaction.save(
            candidate.project,
            savedRevision,
            () => {
              this.assertSelectionRoot(session, requestedRoot);
              this.assertTargetSnapshot(
                targetRoot,
                request.project,
                request.baseRevision,
                request.openInstanceId ?? session.targetOpenInstanceId ?? undefined,
              );
            },
          );
          copiedPaths.length = 0;

          return {
            projectRoot: targetRoot,
            projectId: document.project.id,
            ...(request.openInstanceId !== undefined
              ? { openInstanceId: request.openInstanceId }
              : {}),
            project: document.project,
            baseRevision: request.baseRevision,
            savedRevision,
            sourceProjectName: session.sourceProjectName,
            ...provenance,
            importedAssets: candidate.importedAssets,
            reusedAssetIds: candidate.reusedAssetIds,
            degradedAssetReuseCount: candidate.importedAssets.filter(asset => degradedAssetTargetIds.has(asset.id)).length,
            importedAnimations: candidate.importedAnimations,
            reusedAnimationIds: candidate.reusedAnimationIds,
            importedCharacters: candidate.importedCharacters,
            reusedCharacterIds: candidate.reusedCharacterIds,
            importedVoiceProfiles: candidate.importedVoiceProfiles,
            createdShotIds: candidate.createdShotIds,
            ...(candidate.shotTemplateResults.length ? { shotTemplateResults: candidate.shotTemplateResults } : {}),
            ...(candidate.compositionResults?.length ? { compositionResults: candidate.compositionResults } : {}),
            ...(candidate.wholeShotResults?.length ? { wholeShotResults: candidate.wholeShotResults } : {}),
            ...(candidate.importedAnimationSegmentIds?.length ? { importedAnimationSegmentIds: candidate.importedAnimationSegmentIds } : {}),
            ...(candidate.importedActions?.length ? { importedActions: candidate.importedActions } : {}),
            ...(candidate.importedMotionPresetIds?.length ? { importedMotionPresetIds: candidate.importedMotionPresetIds } : {}),
            ...(candidate.importedActionRecipeIds?.length ? { importedActionRecipeIds: candidate.importedActionRecipeIds } : {}),
            ...(candidate.importedShotTemplateIds?.length ? { importedShotTemplateIds: candidate.importedShotTemplateIds } : {}),
            nameConflicts: candidate.nameConflicts,
          };
        },
        session.historicalFlashback ? targetRoot : undefined,
      );
      this.selections.delete(request.sourceToken);
      // Failure to renew browsing cannot turn a committed write into an apply failure.
      const continuation = request.continueSource && !session.historicalFlashback
        ? await this.continueSelection(session, operation).catch(() => undefined) : undefined;
      return continuation ? { ...operation, continuation } : operation;
    } catch (error) {
      const residualPaths: string[] =
        error instanceof AssetImportFileSystemCleanupError
          ? [...error.residualPaths]
          : [];
      const seenResiduals = new Set(residualPaths);

      if (copiedPaths.length > 0) {
        for (const copiedPath of [...copiedPaths].reverse()) {
          try {
            await this.fileSystem.rollbackImportedFile(copiedPath);
          } catch {
            if (!seenResiduals.has(copiedPath)) {
              seenResiduals.add(copiedPath);
              residualPaths.push(copiedPath);
            }
          }
        }
        copiedPaths.length = 0;
      }

      if (residualPaths.length > 0) {
        throw this.error(
          'PROJECT_RESOURCE_ROLLBACK_FAILED',
          targetRoot,
          error instanceof AssetImportFileSystemCleanupError
            ? '复制文件清理未完成，请手动检查目标项目中的残留文件。'
            : '导入失败且部分新文件未能清理，请手动检查目标项目中的残留文件。',
          { cause: error, residualPaths },
        );
      }
      if (error instanceof ProjectResourceImportServiceError) throw error;
      throw this.error(
        'PROJECT_RESOURCE_OPERATION_FAILED',
        targetRoot,
        '跨项目导入失败，目标项目未发生更改。',
        { cause: error },
      );
    }
  }

  private resolveSelection(
    session: SelectionSession,
    selections: readonly ProjectResourceImportSelection[],
  ): ProjectResourceImportSelection[] {
    if (selections.length > MAX_SELECTIONS) {
      throw this.error(
        'PROJECT_RESOURCE_SELECTION_UNSUPPORTED',
        session.targetRoot,
        `一次最多选择 ${MAX_SELECTIONS} 项。`,
      );
    }
    if (session.historicalFlashback && (selections.length !== 1 ||
      JSON.stringify(selections[0]) !== JSON.stringify(session.historicalFlashback.selection)))
      throw this.error('PROJECT_RESOURCE_SELECTION_UNSUPPORTED', session.targetRoot, '只可导入已核对的独立回忆新镜。');
    const optionByKey = new Map(
      session.options.map((option) => [resourceKey(option), option]),
    );
    const seen = new Map<string, 'instantiate' | 'retain'>();
    const selected: ProjectResourceImportSelection[] = [];
    const unsupported: string[] = [];
    for (const selection of selections) {
      const key = resourceKey(selection);
      const mode = session.library?.resource?.kind === 'shot-template' ? 'retain' : selection.templateMode ?? 'instantiate';
      if (seen.has(key)) {
        if (selection.kind === 'character-action') unsupported.push('Select each action only once.');
        if (selection.kind === 'whole-shot') unsupported.push('Select each complete Shot only once.');
        if (seen.get(key) !== mode) unsupported.push('同一镜头模板只能选择一种导入方式');
        continue;
      }
      seen.set(key, mode);
      const option = optionByKey.get(key);
      if (!option) {
        unsupported.push('所选资源已不存在');
      } else if (!option.supported) {
        unsupported.push(`${option.name}：${option.reason ?? '无法导入'}`);
      } else {
        selected.push(session.library?.resource?.kind === 'shot-template' ? { ...selection, templateMode: 'retain' } : selection);
      }
    }
    if (unsupported.length > 0) {
      throw this.error(
        'PROJECT_RESOURCE_SELECTION_UNSUPPORTED',
        session.targetRoot,
        unsupported.slice(0, 8).join('；'),
      );
    }
    return selected;
  }

  private async preflightSourceAssets(
    sourceRoot: string,
    assets: readonly Asset[],
    targetRoot: string,
  ): Promise<PreflightSourceAsset[]> {
    const planned: PreflightSourceAsset[] = [];
    for (const sourceAsset of assets) {
      const sourcePath = await resolveProjectAssetPath(
        sourceRoot,
        sourceAsset.relativePath,
        { preservePermissionErrors: true },
      ).catch((error: unknown) => {
        throw this.error(
          'PROJECT_RESOURCE_SOURCE_INVALID',
          targetRoot,
          `无法安全读取“${sourceAsset.name}”。`,
          { cause: error },
        );
      });
      if (!sourcePath) {
        throw this.error(
          'PROJECT_RESOURCE_SOURCE_INVALID',
          targetRoot,
          `“${sourceAsset.name}”文件缺失或路径不安全，请检查来源项目后重新预览导入。`,
        );
      }

      const normalizedMime = sourceAsset.mimeType.trim().toLowerCase();
      if (sourceAsset.kind === 'image' && normalizedMime === 'image/svg+xml') {
        const verified = await this.inspectSvgAsset(
          sourcePath,
          sourceAsset,
          targetRoot,
        );
        planned.push(verified);
        continue;
      }

      if (sourceAsset.kind === 'image' || sourceAsset.kind === 'audio') {
        let media;
        let sha256: string;
        try {
          media = await this.inspectionService.inspect(
            sourcePath,
            sourceAsset.mimeType,
          );
          sha256 = (await this.hashService.hashFile(sourcePath)).hex;
        } catch (error) {
          throw this.error(
            'PROJECT_RESOURCE_SOURCE_INVALID',
            targetRoot,
            `“${sourceAsset.name}”不是可用的受支持媒体文件。`,
            { cause: error },
          );
        }
        const dimensionsMismatch =
          sourceAsset.kind === 'image' &&
          (media.width !== sourceAsset.width ||
            media.height !== sourceAsset.height);
        if (
          media.kind !== sourceAsset.kind ||
          media.mimeType !== normalizedMime ||
          dimensionsMismatch ||
          (sourceAsset.sha256 && sourceAsset.sha256 !== sha256)
        ) {
          throw this.error(
            'PROJECT_RESOURCE_SOURCE_INVALID',
            targetRoot,
            `“${sourceAsset.name}”的文件内容与项目记录不一致，请检查来源项目后重新预览导入。`,
          );
        }
        planned.push({
          sourceAsset,
          sourcePath,
          sha256,
          extension: media.extension,
        });
        continue;
      }

      throw this.error(
        'PROJECT_RESOURCE_SELECTION_UNSUPPORTED',
        targetRoot,
        `“${sourceAsset.name}”的资源类型暂不支持跨项目导入。`,
      );
    }
    return planned;
  }

  /**
   * Verifies a JSON-indexed target asset candidate against the actual on-disk
   * file in `targetRoot/assets` before allowing reuse. Only inspects the
   * specific candidate file (no repo-wide hashing); missing, replaced, escaped,
   * or incompatible files return `false` so the caller safely falls back to
   * copying a fresh non-colliding file.
   */
  private async verifyReusableTargetAsset(
    targetRoot: string,
    candidate: Asset,
    expectedSourceSha256: string,
    sourceAsset: Asset,
  ): Promise<boolean> {
    let targetPath: string | null;
    try {
      targetPath = await resolveProjectAssetPath(
        targetRoot,
        candidate.relativePath,
        { preservePermissionErrors: true },
      );
    } catch {
      return false;
    }
    if (!targetPath) return false;

    const normalizedMime = candidate.mimeType.trim().toLowerCase();
    if (candidate.kind === 'image' && normalizedMime === 'image/svg+xml') {
      if (path.extname(targetPath).toLowerCase() !== '.svg') return false;
      try {
        const stats = await stat(targetPath);
        if (!stats.isFile() || stats.size === 0 || stats.size > MAX_SVG_BYTES) {
          return false;
        }
        const content = await readFile(targetPath, 'utf8');
        if (!/<svg[\s>]/iu.test(content)) return false;
        const actualSha256 = (await this.hashService.hashFile(targetPath)).hex;
        return actualSha256 === expectedSourceSha256;
      } catch {
        return false;
      }
    }

    if (candidate.kind === 'image' || candidate.kind === 'audio') {
      try {
        const media = await this.inspectionService.inspect(
          targetPath,
          candidate.mimeType,
        );
        const actualSha256 = (await this.hashService.hashFile(targetPath)).hex;
        if (actualSha256 !== expectedSourceSha256) return false;
        if (media.kind !== candidate.kind || media.mimeType !== normalizedMime) {
          return false;
        }
        if (
          candidate.kind === 'image' &&
          sourceAsset.kind === 'image' &&
          (media.width !== sourceAsset.width ||
            media.height !== sourceAsset.height ||
            media.width !== candidate.width ||
            media.height !== candidate.height)
        ) {
          return false;
        }
        return true;
      } catch {
        return false;
      }
    }

    return false;
  }

  private async inspectSvgAsset(
    sourcePath: string,
    sourceAsset: Asset,
    targetRoot: string,
  ): Promise<PreflightSourceAsset> {
    if (path.extname(sourcePath).toLowerCase() !== '.svg') {
      throw this.error(
        'PROJECT_RESOURCE_SOURCE_INVALID',
        targetRoot,
        `“${sourceAsset.name}”不是有效的 SVG 文件。`,
      );
    }
    let sha256: string;
    try {
      const stats = await stat(sourcePath);
      if (!stats.isFile() || stats.size === 0 || stats.size > MAX_SVG_BYTES) {
        throw new Error('SVG asset size is invalid.');
      }
      const content = await readFile(sourcePath, 'utf8');
      if (!/<svg[\s>]/iu.test(content)) {
        throw new Error('File does not contain an SVG root element.');
      }
      sha256 = (await this.hashService.hashFile(sourcePath)).hex;
    } catch (error) {
      throw this.error(
        'PROJECT_RESOURCE_SOURCE_INVALID',
        targetRoot,
        `“${sourceAsset.name}”不是可用的 SVG 矢量资源。`,
        { cause: error },
      );
    }
    if (sourceAsset.sha256 && sourceAsset.sha256 !== sha256) {
      throw this.error(
        'PROJECT_RESOURCE_SOURCE_INVALID',
        targetRoot,
        `“${sourceAsset.name}”的 SVG 内容与项目记录不一致，请检查来源项目后重新预览导入。`,
      );
    }
    return {
      sourceAsset,
      sourcePath,
      sha256,
      extension: '.svg',
    };
  }

  private assertSelectionRoot(session: SelectionSession | null, requestedRoot: string): asserts session is SelectionSession {
    // Historical series records use a canonical path, while the live editor
    // may retain a junction/Windows short path. Physical identity is required
    // for both spellings, even when their lexical keys match the selection.
    if (session?.historicalFlashback) {
      try {
        // Match fs/promises.realpath used at selection: its native resolver
        // expands Windows 8.3 aliases, unlike the default synchronous walker.
        if (this.pathService.same(realpathSync.native(session.targetRoot), session.targetRealRoot) &&
          this.pathService.same(realpathSync.native(requestedRoot), session.targetRealRoot)) return;
      } catch { /* missing or retargeted directory: require reselection */ }
    } else if (session && this.pathService.same(session.targetRoot, requestedRoot)) return;
    throw this.error('PROJECT_RESOURCE_SELECTION_STALE', requestedRoot, '来源选择已过期，请重新选择来源项目。');
  }

  private assertTargetSnapshot(
    projectRoot: string,
    requestProject: Project,
    baseRevision: number,
    openInstanceId?: number,
  ): ProjectResourceImportSnapshot {
    const snapshot = this.getCurrentProjectSnapshot(projectRoot);
    if (!snapshot) {
      throw this.error(
        'PROJECT_RESOURCE_TARGET_STALE',
        projectRoot,
        '目标项目已关闭或切换，请重新打开后导入。',
      );
    }
    const currentProject = ProjectSchema.parse(snapshot.project);
    const openInstanceMismatch =
      openInstanceId !== undefined &&
      snapshot.openInstanceId !== undefined &&
      snapshot.openInstanceId !== null &&
      snapshot.openInstanceId !== openInstanceId;
    if (
      snapshot.revision !== baseRevision ||
      currentProject.id !== requestProject.id ||
      openInstanceMismatch ||
      !projectsEqual(currentProject, requestProject)
    ) {
      throw this.error(
        'PROJECT_RESOURCE_TARGET_STALE',
        projectRoot,
        '目标项目在选择导入期间已发生变化，请重新开始导入。',
        {
          currentProject,
          currentRevision: snapshot.revision,
        },
      );
    }
    return {
      project: currentProject,
      revision: snapshot.revision,
      openInstanceId: snapshot.openInstanceId,
    };
  }

  hasActiveLibrarySelection(entryId: string, versionId: string) {
    this.pruneSelections();
    return [...this.selections.values()].some(({ library }) =>
      library?.entryId === entryId && (library.versionId === versionId ||
        library.sync?.previous.id === versionId || library.sync?.context?.earlierVersions?.has(versionId)));
  }

  private getSelection(sourceToken: string): SelectionSession | null {
    this.pruneSelections();
    return this.selections.get(sourceToken) ?? null;
  }

  private pruneSelections(): void {
    const cutoff = this.now().getTime() - SELECTION_TTL_MS;
    for (const [token, session] of this.selections) {
      if (session.createdAt < cutoff) this.selections.delete(token);
    }
  }

  private createUniqueId(usedIds: Set<string>): string {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const id = this.createId();
      if (!UUID_PATTERN.test(id) || usedIds.has(id)) continue;
      usedIds.add(id);
      return id;
    }
    throw new Error('Could not allocate a unique Project resource identity.');
  }

  private error(
    code: ProjectResourceImportErrorCode,
    projectRoot: string,
    message: string,
    details: ServiceErrorDetails = {},
  ): ProjectResourceImportServiceError {
    return new ProjectResourceImportServiceError(
      code,
      projectRoot,
      message,
      details,
    );
  }
}

function resourceKey(resource: { kind: string; id: string }): string {
  return `${resource.kind}:${resource.id}`;
}

function projectsEqual(left: Project, right: Project): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
