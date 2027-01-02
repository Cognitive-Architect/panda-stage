import { tryParseImageAppend } from '../../domain/models/project';
import { OwnedDirectoryChangedError, OwnedTreeLedger, pinOwnedDirectory } from './owned-directory';
import { summarizeArsenalNoteTransfer } from '../../domain/services/ArsenalNotes';
import { localTransitionReceipts } from '../../domain/models/editorialSequence';
import { imageSourceIdentity } from '../../domain/models/partSourceEvidence';
import { normalizeSingleSeriesEpisodeOptions, type SeriesSingleEpisodeOptions } from '../../domain/models/seriesTemplate';
import { planSeriesEpisode, planSeriesTemplate, seriesSlotValues } from '../../domain/services/SeriesTemplateService';
import { readFileSync, lstatSync, realpathSync } from 'node:fs';
import { selectedSourceVersion } from './selected-source-version';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { canonicalPortableProjectRoot, comparePortableDependencies, createPortableManagedReadCache, inspectPortableManagedPage, inspectPortableProgress, portableDelivery, portableManagedManifestPage, readPortableManagedAssetChunk, restorePortableManagedAsset, readPortableProjectSeal, readPortableProjectSealChunk, readPortableReceiveReceipt, retainPortableReceiveReceipt } from './portable-project-seal';
import path from 'node:path';
import { ZodError } from 'zod';
import { areJsonValuesEqual } from '../../shared/json-value-equality';
import {
  PROJECT_FPS,
  PROJECT_HEIGHT,
  PROJECT_SCHEMA_VERSION,
  PROJECT_WIDTH,
  ProjectSchema,
  UnsupportedSchemaVersionError,
  migrateProject,
  detectSchemaVersion,
  type DetectedSchemaVersion,
  type Project,
} from '../../domain';
import {
  PROJECT_ROOT_EXTENSION,
  PROJECT_TEMPLATE_EXTENSION,
  ProjectCreateMetadataSchema,
  type PortableCreativeKnowledge,
  projectNameIssue,
  type ProjectCreateMetadata,
  ProjectDocumentSchema,
  type ProjectDocument,
  type SavedPerformanceIssue,
  type ProjectErrorCode,
  type ProjectSaveTemplateRequest,
  type ProjectTrackedSaveRequest,
} from '../../shared/project-api';
import {
  AtomicWriteCommitRejectedError,
  ProjectFileNotFoundError,
  ProjectFileSystemService,
  ProjectRootAlreadyExistsError,
} from './ProjectFileSystemService';
import { ProjectOperationCoordinator } from './ProjectOperationCoordinator';
import { PathService } from './PathService';
import { HashService } from './HashService';
import { resolveProjectAssetPath } from './project-asset-path';
import type { RecoveryProtectedCopyRequest } from '../../shared/recovery-api';
import type { DesktopProjectHandoffWorkbenchRequest } from '../../shared/desktop-automation-api';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { recordUpgradeReceipt } from './project-structure-cleanup';
import { encodeProjectFile, hasStructureFiles, hydrateProjectFile } from './project-structure-files';
import { ProjectSnapshotEncoder } from './project-snapshot-encoder';
import { claimLocalProfileLease } from './local-profile-lease';
import type { EditorSaveOwner } from './AutosaveService';

/** A copy may have reached its exact destination. It must be inspected, not replayed. */
export class ProtectedCopyOutcomeUnknownError extends Error {}

export class HistoricalAssetError extends Error {
  constructor(readonly reason: 'missing' | 'changed' | 'unverified', readonly relativePath: string) {
    const detail = {
      missing: 'bytes missing or outside project',
      changed: 'bytes changed',
      unverified: 'has no recorded SHA',
    }[reason];
    super(`Historical asset ${detail}: ${relativePath}`);
  }
}

type ReceiveStatus = Extract<DesktopProjectHandoffWorkbenchRequest, { kind: 'receive-status' }>;
type ReceiveRequest = Omit<ReceiveStatus['command'], 'kind'>;
// Only the digest belongs in the local receipt. The selected paths and the
// one-time request ID stay out of the portable Project and sealed package.
function receiveRequestDigest(request: ReceiveRequest, receiveId: string, destination: string, projectId: string) {
  return createHash('sha256').update(stableReceiptJson({ request, receiveId, destination, projectId })).digest('hex');
}

function portableCreativeKnowledge(sealed: Project, current: Project): PortableCreativeKnowledge {
  return {
    notes: summarizeArsenalNoteTransfer(sealed, current),
    noteProof: 'authored-inputs-only',
    shelf: 'separate-package-required',
    crossWorkExperience: 'separate-local-grant-required',
    secondPhysicalMachine: 'not-verified',
  };
}

const OpenedHeader = ProjectDocumentSchema.omit({ project: true });

export type ProjectSaveSource = 'explicit-save' | 'transaction';

type SavedFile = { serialized: string; journal?: string };
type SaveBase = { disk?: SavedFile; lane?: SaveLane; project: Project; version: string | undefined; owner?: EditorSaveOwner | null };

export interface ProjectServiceOptions {
  /** Production routes pre-migration trials to application-owned recovery. */
  onTrialOpen?: (root: string, sourceVersion?: string) => void;
  /** Select the new disk layout only for newly created projects. */
  structureFiles?: boolean;
  fileSystem?: ProjectFileSystemService;
  castNewSeriesEpisode?: (document: ProjectDocument, template: Project, recognizedDefault: boolean) => Promise<ProjectDocument>;
  now?: () => Date;
  createId?: () => string;
  onProjectSaved?: (
    projectRoot: string,
    project: Project,
    revision?: number,
    context?: { source: ProjectSaveSource; previous?: Project; editorRoot?: string; owner?: EditorSaveOwner | null },
  ) => void | SavedPerformanceIssue[] | Promise<void | SavedPerformanceIssue[]>;
  onProjectOpened?: (
    projectRoot: string,
    project: Project,
  ) => void | Promise<void>;
  onPostSaveError?: (error: unknown) => void;
  coordinator?: ProjectOperationCoordinator;
  pathService?: PathService;
  getCurrentProjectSnapshot?: (
    projectRoot: string,
  ) => ProjectRevisionSnapshot | null;
  borrowTrackedProjectForSave?: (request: ProjectTrackedSaveRequest) => Project | null;
  getTrackedUpdateToken?: (
    request: Pick<ProjectTrackedSaveRequest, 'projectRoot' | 'projectId' | 'openInstanceId' | 'revision'>,
  ) => string | undefined;
  borrowSaveOwner?: (projectRoot: string) => EditorSaveOwner | null;
  canRestorePortableDependency?: () => boolean;
}

type EpisodePublicationEvidence = { ledger: OwnedTreeLedger; sourceLedger: OwnedTreeLedger; expected: ReadonlyMap<string, string> };

export interface ProjectRevisionSnapshot {
  project: Project;
  revision: number;
  openInstanceId?: number | null;
}

export type ProjectTrackedSaveDocument = ProjectDocument & {
  fileVersion?: string;
  nextUpdateToken?: string;
};

interface AcceptedSave {
  proof: ProjectTrackedSaveRequest;
  project: Project;
  owner?: EditorSaveOwner | null;
  epoch?: number;
}

interface SaveLane {
  installedBytes?: string;
  active: AcceptedSave;
  pending?: {
    save: AcceptedSave;
    resolve: (document: ProjectTrackedSaveDocument) => void;
    reject: (error: unknown) => void;
  };
}

export interface ProjectTransaction {
  projectRoot: string;
  existingDocument: ProjectDocument;
  save(
    project: Project,
    revision?: number,
    commitGuard?: () => void,
  ): Promise<ProjectDocument>;
}

export class ProjectServiceError extends Error {
  readonly currentProject: Project | undefined;
  readonly currentRevision: number | undefined;

  constructor(
    readonly code: ProjectErrorCode,
    readonly projectRoot: string,
    message: string,
    options: ErrorOptions & {
      currentProject?: Project;
      currentRevision?: number;
    } = {},
  ) {
    super(message, options);
    this.name = 'ProjectServiceError';
    this.currentProject = options.currentProject;
    this.currentRevision = options.currentRevision;
  }
}

export class ProjectService {
  private readonly fileSystem: ProjectFileSystemService;
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly castNewSeriesEpisode: ProjectServiceOptions['castNewSeriesEpisode'];
  private readonly onProjectSaved: ProjectServiceOptions['onProjectSaved'];
  private readonly onPostSaveError: (error: unknown) => void;
  private readonly onProjectOpened:
    | ((projectRoot: string, project: Project) => void | Promise<void>)
    | null;
  private readonly coordinator: ProjectOperationCoordinator;
  private readonly pathService: PathService;
  private readonly getCurrentProjectSnapshot:
    | ((projectRoot: string) => ProjectRevisionSnapshot | null)
    | null;

  private readonly borrowTrackedProjectForSave: ProjectServiceOptions['borrowTrackedProjectForSave'];
  private readonly getTrackedUpdateToken: ProjectServiceOptions['getTrackedUpdateToken'];
  private readonly borrowSaveOwner: ProjectServiceOptions['borrowSaveOwner'];
  private readonly canRestorePortableDependency: ProjectServiceOptions['canRestorePortableDependency'];
  private readonly structureFiles: boolean;
  private readonly onTrialOpen?: ProjectServiceOptions['onTrialOpen'];
  private readonly trialSources = new WeakSet<Project>();
  private readonly separated = new WeakSet<Project>();
  private readonly trackedSaveEncoder = new ProjectSnapshotEncoder();
  private lastTrackedWrite?: { disk: SavedFile; root: string; version: string; project: Project; openToken?: string };

  constructor(options: ProjectServiceOptions = {}) {
    this.structureFiles = options.structureFiles ?? false;
    this.onTrialOpen = options.onTrialOpen;
    this.fileSystem = options.fileSystem ?? new ProjectFileSystemService();
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomUUID;
    this.onProjectSaved = options.onProjectSaved;
    this.castNewSeriesEpisode = options.castNewSeriesEpisode;
    this.onPostSaveError = options.onPostSaveError ?? (() => undefined);
    this.onProjectOpened = options.onProjectOpened ?? null;
    this.coordinator =
      options.coordinator ?? new ProjectOperationCoordinator();
    this.pathService = options.pathService ?? new PathService();
    this.getCurrentProjectSnapshot =
      options.getCurrentProjectSnapshot ?? null;
    this.borrowTrackedProjectForSave = options.borrowTrackedProjectForSave;
    this.getTrackedUpdateToken = options.getTrackedUpdateToken;
    this.borrowSaveOwner = options.borrowSaveOwner;
    this.canRestorePortableDependency = options.canRestorePortableDependency;
  }

  /** Background series writes share the same on-disk format policy, not editor
   * callbacks or recovery registrations. Recheck the file under the writer lock. */
  seriesWriter(coordinator: ProjectOperationCoordinator = this.coordinator, onProjectSaved?: ProjectServiceOptions['onProjectSaved']) {
    return new ProjectService({ coordinator, onProjectSaved, structureFiles: this.structureFiles,
      onTrialOpen: this.onTrialOpen ? () => undefined : undefined });
  }

  async create(
    rawProjectRoot: string,
    rawMetadata: ProjectCreateMetadata,
    writeGuard?: () => void,
    onOwnedDirectory?: (check: () => void) => void,
    ledger?: OwnedTreeLedger,
  ): Promise<ProjectDocument> {
    const projectRoot = this.resolveProjectRoot(rawProjectRoot);
    try {
      const metadata = ProjectCreateMetadataSchema.parse(rawMetadata);
      return await this.writeNewProject(projectRoot, () => {
        const timestamp = this.now().toISOString();
        return ProjectSchema.parse({
          schemaVersion: PROJECT_SCHEMA_VERSION,
          id: this.createId(),
          name: metadata.name,
          width: PROJECT_WIDTH,
          height: PROJECT_HEIGHT,
          fps: PROJECT_FPS,
          assets: [],
          animations: [],
          characters: [],
          voiceProfiles: [],
          subtitleStyles: [
            {
              id: this.createId(),
              name: 'Default subtitles',
              fontFamily: 'Microsoft YaHei',
              fontSize: 44,
              textColor: '#fffdf6',
              // Issue #467 R4: new projects start with a text-only subtitle
              // presentation while retaining the persisted style field.
              backgroundColor: '#0a141100',
              position: 'bottom',
              align: 'center',
              maxWidth: 1600,
            },
          ],
          shots: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      }, undefined, writeGuard ? { requireAllAssets: true, commitGuard: writeGuard, writeGuard, onOwnedDirectory, ledger } : undefined);
    } catch (error) {
      throw this.mapError('create', projectRoot, error);
    }
  }

  /**
   * Creates a project inside `rawParentDirectory` from a bare project name.
   *
   * The Renderer is never allowed to assemble the final project root, so this
   * method owns the path join, the containment check, and the `.pandastage`
   * suffix. Blank and template-based projects share the same directory
   * reservation and atomic document write.
   *
   * @param rawParentDirectory - Directory that will contain the project root.
   * @param rawProjectName - Bare project name without the `.pandastage` suffix.
   * @param rawMetadata - Project metadata used to seed `project.json`.
   * @param templateRoot - Optional source template directory.
   * @returns The freshly created project document.
   */
  async publishEpisode(parent: string, project: Project, staging: string, receipt: string | ((project: Project) => string), commitGuard: () => void = () => {}, onOwnedDirectory?: (check: () => void) => void,
    publication?: EpisodePublicationEvidence, verifyInputs?: () => void): Promise<ProjectDocument> {
    const root = this.resolveNewProjectRoot(parent, project.name);
    // A draft lives in a user-visible directory too. Only remove the
    // leaves this publication created and can still account for.
    const ledger = publication?.ledger ?? new OwnedTreeLedger(root);
    // Private stage reads keep their own descriptor and digest checks. Recheck
    // the retained actor/shot set per asset and at publication, not for every
    // chunk of an unrelated file. Access is still checked on every I/O.
    const evidence = publication ?? { ledger, beforeAsset: verifyInputs, expected: new Map(project.assets.flatMap(asset =>
      asset.sha256 ? [[asset.relativePath, asset.sha256] as const] : [])) };
    return this.writeNewProject(root, () => ProjectSchema.parse(project), staging,
      { requireAllAssets: true, commitGuard: () => { commitGuard(); verifyInputs?.(); ledger.assertFinalizedFiles(); },
        writeGuard: commitGuard, onOwnedDirectory, ledger, publication: evidence,
        verifyCopy: async normalized => {
          verifyInputs?.();
          const payload = typeof receipt === 'string' ? receipt : receipt(normalized);
          const receiptPath = path.join(root, 'episode-receipt.json');
          commitGuard();
          const handle = await open(receiptPath, 'wx', 0o600);
          try {
            ledger.trackFile(receiptPath, await handle.stat({ bigint: true }));
            commitGuard(); await handle.writeFile(payload, 'utf8'); await handle.sync();
          } catch (error) {
            // Interrupted bytes might include a different writer's changes.
            ledger.forgetFile(receiptPath);
            throw error;
          } finally { await handle.close(); }
          ledger.finalizeDocument(receiptPath, payload);
        } }).catch(error => {
          if (!publication && error instanceof OwnedDirectoryChangedError)
            throw new OwnedDirectoryChangedError(project.name + '.pandastage：' + error.message);
          throw error;
        });
  }

  async createAt(
    rawParentDirectory: string,
    rawProjectName: string,
    rawMetadata: ProjectCreateMetadata,
    templateRoot?: string,
    seriesEpisode?: SeriesSingleEpisodeOptions,
    episodePlanning?: Parameters<typeof planSeriesEpisode>[2],
    templateEvidence?: {
      isCurrent: (template: Project) => boolean;
      prepareCopy: (root: string, planned: ReturnType<typeof planSeriesEpisode>) => {
        allowMissingAsset: (relativePath: string) => boolean;
        verifyCopy: (snapshot: Project) => Promise<void>;
      };
    },
  ): Promise<ProjectDocument> {
    const projectRoot = this.resolveNewProjectRoot(rawParentDirectory, rawProjectName);
    if (!templateRoot) {
      if (seriesEpisode) throw new ProjectServiceError('INVALID_TEMPLATE', projectRoot, '建立系列分集需要指定模板。');
      return this.create(projectRoot, rawMetadata);
    }
    const source = this.pathService.resolve(templateRoot);
    if (!this.pathService.basename(source).toLowerCase().endsWith(PROJECT_TEMPLATE_EXTENSION)) {
      throw new ProjectServiceError('INVALID_TEMPLATE', source, '请选择 Panda Stage 模板文件夹。');
    }
    return this.coordinator.runExclusive(source, async () => {
      let template: Project;
      try {
        template = migrateProject(await hydrateProjectFile(source, JSON.parse(await this.fileSystem.readProjectFile(source))));
      } catch (error) {
        throw new ProjectServiceError('INVALID_TEMPLATE', source, '无法读取模板，请选择有效的 Panda Stage 模板。', { cause: error });
      }
      try {
        // Compare on the actual source snapshot used below while the template
        // coordinator is held; a separate earlier preview is not a write guard.
        if (templateEvidence && !templateEvidence.isCurrent(template))
          throw new ProjectServiceError('INVALID_TEMPLATE', source, '模板内容已变化，不能自动替换冻结的模板输入。');
        const { name } = ProjectCreateMetadataSchema.parse(rawMetadata);
        const planned = seriesEpisode ? planSeriesEpisode(template, normalizeSingleSeriesEpisodeOptions(seriesEpisode), episodePlanning) : undefined;
        if (planned && !planned.project) throw new ProjectServiceError('INVALID_TEMPLATE', source,
          [...planned.issues, ...planned.missing.map(slot => `未绑定“${slot.label}”`)].join('；'));
        if (template.seriesTemplate?.kind === 'template' && !planned)
          throw new ProjectServiceError('INVALID_TEMPLATE', source, '请选择分集编号与剧情时段后再创建系列工程。');
        const created = await this.writeNewProject(projectRoot, () => this.createCopySnapshot(planned?.project ?? template, name),
          source, planned ? { requireAllAssets: true, commitGuard: () => undefined,
            ...templateEvidence?.prepareCopy(projectRoot, planned),
          } : undefined);
        if (!planned || templateEvidence || !this.castNewSeriesEpisode) return created;
        try { return await this.castNewSeriesEpisode(created, template, seriesEpisode?.resourceMode === undefined); }
        catch (error) {
          await this.fileSystem.removeNewProjectRoot(projectRoot).catch(() => undefined);
          throw new ProjectServiceError('INVALID_TEMPLATE', source, error instanceof Error ? error.message : '新集角色版本核对失败。');
        }
      } catch (error) {
        throw this.mapError('create', projectRoot, error);
      }
    });
  }

  async saveAsTemplate(request: ProjectSaveTemplateRequest): Promise<ProjectDocument> {
    const source = this.resolveProjectRoot(request.projectRoot);
    const destination = this.resolveNewProjectRoot(request.parentDirectory, request.templateName, PROJECT_TEMPLATE_EXTENSION);
    return this.coordinator.runExclusive(source, async () => {
      try {
        const project = ProjectSchema.parse(request.project);
        if (this.getCurrentProjectSnapshot) this.assertAuthoritativeSaveSnapshot(source, project, request.revision);
        await this.fileSystem.assertProjectRoot(source);
        const draft = request.series ? planSeriesTemplate(project, request.series) : undefined;
        if (draft && !draft.project) throw new ProjectServiceError('INVALID_TEMPLATE', source, draft.issues.join('；'));
        return await this.writeNewProject(destination, () => this.createCopySnapshot(draft?.project ?? project, request.templateName), source,
          draft ? { requireAllAssets: true, commitGuard: () => { if (this.getCurrentProjectSnapshot)
            this.assertAuthoritativeSaveSnapshot(source, project, request.revision); } } : undefined);
      } catch (error) {
        throw this.mapError('create', destination, error);
      }
    });
  }

  async readSeriesTemplate(rawTemplateRoot: string, pinnedBytes?: Buffer): Promise<Project> {
    const source = this.pathService.resolve(rawTemplateRoot);
    if (!this.pathService.basename(source).toLowerCase().endsWith(PROJECT_TEMPLATE_EXTENSION))
      throw new ProjectServiceError('INVALID_TEMPLATE', source, '请指定已有 Panda Stage 系列模板。');
    const serialized = pinnedBytes ? pinnedBytes.toString('utf8') : await this.fileSystem.readProjectFile(source);
    const project = migrateProject(await hydrateProjectFile(source, JSON.parse(serialized)));
    if (project.seriesTemplate?.kind !== 'template') throw new ProjectServiceError('INVALID_TEMPLATE', source, '此目录不是版本化系列模板。');
    return project;
  }

  /** Read only template metadata for the creation dialog; no recent/session side effects. */
  async inspectTemplate(rawTemplateRoot: string): Promise<{
    templateRoot: string;
    name: string;
    shotCount: number;
    assetCount: number;
    characterCount: number;
    series?: Project['seriesTemplate'];
    seriesChoices?: { slotId: string; values: { id: string; name: string }[] }[];
  }> {
    const source = this.pathService.resolve(rawTemplateRoot);
    if (!this.pathService.basename(source).toLowerCase().endsWith(PROJECT_TEMPLATE_EXTENSION)) {
      throw new ProjectServiceError('INVALID_TEMPLATE', source, '请选择 Panda Stage 模板文件夹。');
    }
    return this.coordinator.runExclusive(source, async () => {
      let template: Project;
      try {
        template = migrateProject(await hydrateProjectFile(source, JSON.parse(await this.fileSystem.readProjectFile(source))));
      } catch (error) {
        throw new ProjectServiceError('INVALID_TEMPLATE', source, '无法读取模板，请选择有效的 Panda Stage 模板。', { cause: error });
      }
      return {
        templateRoot: source,
        name: template.name,
        shotCount: template.shots.length,
        assetCount: template.assets.length,
        characterCount: template.characters.length,
        ...(template.seriesTemplate ? { series: template.seriesTemplate,
          seriesChoices: template.seriesTemplate.spec.slots.map(slot => ({ slotId: slot.id, values: seriesSlotValues(template, slot.kind) })) } : {}),
      };
    });
  }

  /** Publish a standalone native Project copy, without saving or switching the source editor. */
  /** Verify Main still tracks the exact open instance and project snapshot the user asked to copy. */
  assertOpenInstance(projectRoot: string, request: {
    projectId: string;
    project: Project;
    openInstanceId: number;
    revision: number;
  }): void {
    const source = this.resolveProjectRoot(projectRoot);
    const parsed = ProjectSchema.parse(request.project);
    const snapshot = this.getCurrentProjectSnapshot?.(source);
    if (!snapshot) {
      throw new ProjectServiceError(
        'PROJECT_SAVE_STALE_REVISION',
        source,
        `Cannot copy at ${source}: Main Process has no authoritative open project. Reopen the project and retry.`,
      );
    }
    if (snapshot.project.id !== request.projectId || snapshot.openInstanceId !== request.openInstanceId) {
      throw new ProjectServiceError(
        'PROJECT_SAVE_STALE_REVISION',
        source,
        `Cannot copy at ${source}: the open project instance changed. Reopen the project and retry.`,
        { currentProject: ProjectSchema.parse(snapshot.project), currentRevision: snapshot.revision },
      );
    }
    this.assertAuthoritativeSaveSnapshot(source, parsed, request.revision, request.openInstanceId);
  }

  /** Upgrade keeps the logical identity. The exclusive reservation stays unopenable
   * until the native atomic project.json install; never rename over someone else's directory. */
  async upgradeProject(request: {
    projectRoot: string; project: Project; upgradeSourceVersion: string;
    parentDirectory?: string; projectName?: string;
    editor?: { openInstanceId: number; revision: number };
  }, assertActive: () => void = () => {}): Promise<{ document: ProjectDocument; reused: boolean }> {
    const root = this.resolveProjectRoot(request.projectRoot);
    const source = this.resolveProjectRoot(await realpath(root));
    const parent = request.parentDirectory ? await realpath(request.parentDirectory) : path.dirname(source);
    const destination = this.resolveNewProjectRoot(parent, request.projectName ??
      path.basename(source, path.extname(source)) + '-新版');
    const relative = path.relative(source, destination);
    if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)))
      throw new ProjectServiceError('INVALID_PROJECT_ROOT', destination, '新版不能放入原稿目录。');
    const checkParent = pinOwnedDirectory(parent);
    const checkSource = pinOwnedDirectory(source);
    return this.coordinator.runExclusive(source, async () => {
      const version = await this.fileSystem.projectFileVersion(source);
      const validate = () => {
        assertActive(); checkParent(); checkSource();
        if (!version || !this.fileSystem.matchesProjectVersion(source, version) ||
            !this.fileSystem.matchesProjectVersion(root, version)) throw this.diskChanged(source);
      };
      const original = await this.openReadOnly(source, undefined, true);
      validate();
      const project = ProjectSchema.parse(request.project);
      if (original.project.id !== project.id || original.upgradeSourceVersion !== request.upgradeSourceVersion)
        throw this.diskChanged(source);
      const guard = () => {
        validate();
        if (request.editor) this.assertOpenInstance(root, { ...request.editor, projectId: project.id, project });
        else if (this.getCurrentProjectSnapshot?.(root) || this.getCurrentProjectSnapshot?.(source) ||
                 !areJsonValuesEqual(original.project, project)) throw this.diskChanged(source);
      };
      guard();
      // A missing legacy file must remain relinkable on the new side. Only
      // confirmed absences already in the original catalog qualify, never a
      // corrupt file, denied read, or a dependency lost during publication.
      const missing = new Set<string>();
      if (request.editor) for (const asset of original.project.assets) {
        try {
          if (!await resolveProjectAssetPath(source, asset.relativePath,
            { preservePermissionErrors: true, preserveMissingErrors: true })) throw this.diskChanged(source);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          missing.add(asset.relativePath);
        }
      }
      const receipt = path.join(destination, '.upgrade-source');
      const proof = createHash('sha256').update(JSON.stringify([source, destination,
        project.id, request.upgradeSourceVersion, project, [...missing]])).digest('hex');
      const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (existing) {
        const checkExisting = pinOwnedDirectory(destination);
        const witness = await lstat(receipt);
        if (!witness.isFile() || witness.size !== proof.length) throw this.diskChanged(destination);
        const handle = await open(receipt, 'r');
        try {
          const actual = await handle.stat();
          if (actual.ino !== witness.ino || actual.dev !== witness.dev || await handle.readFile('utf8') !== proof)
            throw this.diskChanged(destination);
        } finally { await handle.close(); }
        const targetVersion = await this.fileSystem.projectFileVersion(destination);
        const document = await this.openReadOnly(destination, undefined, true);
        const hasher = new HashService();
        const checked = new Map<string, string>();
        for (const asset of [...original.project.assets, ...project.assets]) {
          let actual = checked.get(asset.relativePath);
          if (!actual) {
            const location = await resolveProjectAssetPath(destination, asset.relativePath, {
              preservePermissionErrors: true, preserveMissingErrors: true,
            }).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT' || !missing.has(asset.relativePath)) throw error;
              return undefined;
            });
            if (location === undefined) continue;
            if (!location) throw this.diskChanged(destination);
            actual = (await hasher.hashFile(location)).hex;
            checked.set(asset.relativePath, actual);
          }
          const originalFile = !asset.sha256 && await resolveProjectAssetPath(source, asset.relativePath);
          const expected = asset.sha256 ?? (originalFile && (await hasher.hashFile(originalFile)).hex);
          if (expected !== actual) throw this.diskChanged(destination);
        }
        checkExisting(); guard();
        if (!targetVersion || !this.fileSystem.matchesProjectVersion(destination, targetVersion) ||
            document.upgradeSourceVersion || !areJsonValuesEqual(document.project, project)) throw this.diskChanged(destination);
        return { document, reused: true };
      }
      const ledger = new OwnedTreeLedger(destination);
      const expected = new Map<string, string>();
      const dependencies = [...original.project.assets, ...project.assets];
      for (const asset of dependencies) if (asset.sha256) {
        if (expected.has(asset.relativePath) && expected.get(asset.relativePath) !== asset.sha256)
          throw this.diskChanged(source);
        expected.set(asset.relativePath, asset.sha256);
      }
      let assertTarget: (() => void) | undefined;
      const document = await this.writeNewProject(destination, () => project, source, {
        structureFiles: true, requireAllAssets: true, commitGuard: guard, writeGuard: validate,
        allowMissingAsset: relative => missing.has(relative),
        ledger, publication: { ledger, expected }, extraPaths: original.project.assets.map(asset => asset.relativePath),
        onOwnedDirectory: check => { assertTarget = check; },
        verifyCopy: async () => {
          validate(); assertTarget!();
          const handle = await open(receipt, 'wx', 0o600);
          try {
            ledger.trackFile(receipt, await handle.stat({ bigint: true }));
            await handle.writeFile(proof); await handle.sync();
          } finally { await handle.close(); }
          ledger.finalizeDocument(receipt, proof);
          await recordUpgradeReceipt(receipt, project.id, proof, assertTarget!);
        },
      }).catch(error => {
        if (error instanceof AtomicWriteCommitRejectedError && error.cause instanceof Error) throw error.cause;
        throw error;
      });
      return { document, reused: false };
    });
  }

  async saveAsCopy(request: {
    projectRoot: string;
    parentDirectory: string;
    projectName: string;
    project: Project;
    revision: number;
    openInstanceId: number;
    protectMedia?: true;
    handoffNoteIds?: readonly string[];
  }, assertOpenInstance: () => void, verifyCopiedAssets?: (root: string, project: Project) => Promise<void>,
  allowMissingAsset?: (relativePath: string) => boolean): Promise<ProjectDocument> {
    const source = this.resolveProjectRoot(request.projectRoot);
    const [realSource, realParent] = await Promise.all([realpath(source), realpath(request.parentDirectory)]);
    const destination = this.resolveNewProjectRoot(realParent, request.projectName);
    const relation = path.relative(realSource, destination);
    if (relation === '' || (!path.isAbsolute(relation) && relation !== '..' && !relation.startsWith('..' + path.sep))) {
      throw new ProjectServiceError('INVALID_PROJECT_ROOT', destination, 'A copy cannot be placed inside the source Project.');
    }
    return this.coordinator.runExclusive(source, async () => {
      try {
        const project = ProjectSchema.parse(request.project);
        const check = () => {
          assertOpenInstance();
          if (this.getCurrentProjectSnapshot) {
            this.assertOpenInstance(source, {
              projectId: project.id,
              project,
              openInstanceId: request.openInstanceId,
              revision: request.revision,
            });
          }
        };
        check();
        // The formal snapshot still pins the entire source. Filter only the new
        // copy, including the separately sealed project.json; never edit the source.
        let scopedProject = project;
        if (request.handoffNoteIds !== undefined) {
          const selected = new Set(request.handoffNoteIds);
          const notes = (project.arsenalNotes ?? []).filter(note => selected.has(note.id));
          if (selected.size !== request.handoffNoteIds.length || notes.length !== selected.size)
            throw Error('所选交接场记已变化，请重新核对。');
          scopedProject = { ...project, arsenalNotes: notes.length ? notes : undefined };
        }
        if (request.protectMedia && scopedProject.assets.some(asset => !asset.sha256)) {
          // Only a live conflict copy can acquire evidence for legacy media.
          // Historical recovery must keep requiring the original recorded digest.
          const hasher = new HashService();
          const assets = [];
          for (const asset of scopedProject.assets) {
            if (asset.sha256) assets.push(asset);
            else {
              const file = await this.protectedMediaPath(realSource, asset.relativePath);
              assets.push({ ...asset, sha256: (await hasher.hashFile(file)).hex });
            }
          }
          scopedProject = { ...scopedProject, assets };
        }
        return await this.writeNewProject(destination, () => this.createCopySnapshot(scopedProject, request.projectName),
          source, { structureFiles: true, requireAllAssets: true, commitGuard: check, allowMissingAsset,
            ...(verifyCopiedAssets && { verifyCopy: (snapshot: Project) => verifyCopiedAssets(destination, snapshot) }) });
      } catch (error) {
        if (error instanceof AtomicWriteCommitRejectedError && error.cause instanceof ProjectServiceError) {
          throw error.cause;
        }
        throw this.mapError('create', destination, error);
      }
    });
  }

  private async protectedMediaPath(canonical: string, relative: string) {
    const file = relative.includes(':') ? null : await resolveProjectAssetPath(canonical, relative);
    const relation = file && path.relative(canonical, file);
    if (!file || !relation || path.isAbsolute(relation) || !relation.startsWith('assets' + path.sep))
      throw new HistoricalAssetError('missing', relative);
    return file;
  }

  private async verifyProtectedAssets(root: string, project: Project) {
    const hasher = new HashService();
    const canonical = await realpath(root);
    const pins = new Map<string, string>();
    for (const asset of project.assets) {
      if (!asset.sha256) throw new HistoricalAssetError('unverified', asset.relativePath);
      const file = await this.protectedMediaPath(canonical, asset.relativePath);
      const version = selectedSourceVersion(await lstat(file, { bigint: true }));
      if ((await hasher.hashFile(file)).hex !== asset.sha256)
        throw new HistoricalAssetError('changed', asset.relativePath);
      pins.set(file, version);
    }
    return () => {
      for (const [file, version] of pins) {
        if (!this.pathService.same(realpathSync(file), file) ||
            selectedSourceVersion(lstatSync(file, { bigint: true })) !== version) throw this.diskChanged(root);
      }
    };
  }

  async openProtectedCopy(root: string, expectedId: string) {
    return this.withSavedSnapshot(root, async document => {
      if (document.project.id !== expectedId) return document; // Caller reports the identity mismatch.
      const check = await this.verifyProtectedAssets(document.projectRoot, document.project);
      const current = await this.openReadOnly(document.projectRoot);
      if (!areJsonValuesEqual(document.project, current.project)) throw this.diskChanged(root);
      check();
      return current;
    });
  }

  /** Explicit frozen recovery authority, never the live editor save-copy or restore path. */
  async copyProtectedRecovery(request: RecoveryProtectedCopyRequest,
    loadHistorical: (formal: Project) => Promise<Project>): Promise<ProjectDocument> {
    const parent = await realpath(request.parentDirectory);
    const destination = this.resolveNewProjectRoot(parent, request.projectName);
    const digest = (value: unknown) => createHash('sha256').update(stableReceiptJson(value)).digest('hex');
    const requestSha256 = digest({ ...request, action: undefined, destination });
    if (request.action === 'inspect') {
      // Read-only inspection of a previously authorized exact destination.
      // The source may now have been settled, deleted or closed; no source
      // data is read and no new write authority is granted by its receipt.
      return this.coordinator.runExclusive(destination, async () => {
        const document = await this.openReadOnly(destination);
        const { historicalRecoveryCopyReceipt: receipt, ...project } = document.project;
        if (document.project.id !== request.operationId || receipt?.requestSha256 !== requestSha256 ||
            receipt.projectSha256 !== digest(project)) throw new Error('Original copy result is unknown or changed.');
        (await this.verifyProtectedAssets(destination, document.project))();
        return document;
      });
    }
    const source = this.resolveProjectRoot(request.projectRoot);
    const realSource = await realpath(source);
    const relation = path.relative(realSource, destination);
    if (relation === '' || (!path.isAbsolute(relation) && relation !== '..' && !relation.startsWith('..' + path.sep))) {
      throw new ProjectServiceError('INVALID_PROJECT_ROOT', destination, 'A copy cannot be placed inside the source Project.');
    }
    return this.coordinator.runExclusive(source, async () => {
      const readHistorical = async () => {
        const formal = (await this.openReadOnly(source)).project;
        const historical = await loadHistorical(formal);
        if (formal.id !== request.projectId || historical.id !== request.projectId || historical.id === request.operationId) {
          throw new Error('Historical source identity changed.');
        }
        return historical;
      };
      const historical = await readHistorical();
      const detached = { ...historical };
      delete detached.seriesTemplate;
      (await this.verifyProtectedAssets(source, historical))();
      try {
        return await this.writeNewProject(destination, () => {
          const project = this.createCopySnapshot(detached, request.projectName, { id: request.operationId, timestamp: this.now().toISOString() });
          return ProjectSchema.parse({ ...project, historicalRecoveryCopyReceipt: { requestSha256, projectSha256: digest(project) } });
        }, realSource,
        { requireAllAssets: true, commitGuard: () => undefined, verifyCopy: async snapshot => {
          (await this.verifyProtectedAssets(destination, snapshot))();
          if (stableReceiptJson(await readHistorical()) !== stableReceiptJson(historical)) throw new Error('Historical source changed before publication.');
        } });
      } catch (error) {
        if (error instanceof ProjectRootAlreadyExistsError) throw error;
        // A failed cleanup or an unobservable target cannot establish a rejected write.
        const absent = await lstat(destination).then(() => false, failure => (failure as NodeJS.ErrnoException).code === 'ENOENT');
        if (!absent) throw new ProtectedCopyOutcomeUnknownError('Historical copy result unknown; inspect the original destination.', { cause: error });
        throw error;
      }
    });
  }

  async inspectPortableCopy(packagePath: string, sha256: string, assetOffset?: number) {
    const seal = await readPortableProjectSeal(packagePath, sha256, true);
    const { entries, managed, splitManifest, project, progress, originProjectId, sealedProjectId, revision } = seal;
    const identity = { originProjectId, sealedProjectId, revision, sha256 };
    const { missingManagedFiles } = await portableDelivery(packagePath, seal);
    return { ...identity, purpose: 'editable-handoff' as const, authorization: 'not-established' as const,
      assetFiles: managed.size, shotCount: project.shots.length,
      creativeKnowledge: portableCreativeKnowledge(project, project),
      missingManagedFiles, dependencyState: missingManagedFiles ? 'missing-until-explicitly-restored' : 'sealed-assets-present',
      ...(splitManifest && { format: 'split-manifest', embeddedAssetFiles: entries.size, mediaEvidence: missingManagedFiles - seal.missingStructures.size === managed.size ? 'sealed-manifest-digest-only' : 'verified-managed-files',
        managedManifest: portableManagedManifestPage(seal, assetOffset) }),
      productionState: progress ? 'source-progress-only' : 'not-transferred', operationState: 'unknown', resumeAvailable: false,
      ...(progress && { sourceProgress: progress }) };
  }

  async readPortableCopyChunk(request: { packagePath: string; sha256: string; byteOffset?: number; byteLimit?: number }) {
    return readPortableProjectSealChunk(request.packagePath, request.sha256, request.byteOffset, request.byteLimit);
  }

  async readPortableAssetChunk(request: { packagePath: string; sha256: string; assetId: string; byteOffset?: number; byteLimit?: number }) {
    return readPortableManagedAssetChunk(request.packagePath, request.sha256, request.assetId, request.byteOffset, request.byteLimit);
  }

  async receivePortableCopy(request: ReceiveRequest, receiveId?: string) {
    const sealed = await readPortableProjectSeal(request.packagePath, request.sha256, request.allowMissing);
    const { missingManagedFiles, copyMedia } = await portableDelivery(request.packagePath, sealed);
    if (missingManagedFiles && !request.allowMissing) throw Error('A split manifest requires explicit missing-asset receipt authorization.');
    const parent = await realpath(request.parentDirectory);
    const destination = this.resolveNewProjectRoot(parent, request.projectName);
    // An imported copy is deliberately not registered as the former series episode:
    // that would reintroduce the origin's operation IDs and collision authority.
    const detached = { ...sealed.project };
    delete detached.seriesTemplate;
    const ledger = new OwnedTreeLedger(destination);
    const parentUnchanged = pinOwnedDirectory(parent);
    const document = await this.coordinator.runExclusive(destination, () =>
      this.writeNewProject(destination, () => this.createCopySnapshot(detached, request.projectName), undefined, {
        structureFiles: true, requireAllAssets: missingManagedFiles === sealed.missingStructures.size, ledger, writeGuard: parentUnchanged,
        commitGuard: () => ledger.assertFinalizedFiles(),
        verifyCopy: async snapshot => {
          await copyMedia(destination, ledger);
          await retainPortableReceiveReceipt(destination, snapshot.id, request.packagePath, request.sha256,
            receiveId && receiveRequestDigest(request, receiveId, destination, snapshot.id), ledger, sealed.missingStructures);
        },
      }));
    return { projectRoot: document.projectRoot, projectId: document.project.id, originProjectId: sealed.originProjectId,
      sealedProjectId: sealed.sealedProjectId, sourceRevision: sealed.revision, sha256: sealed.sha256,
      purpose: 'editable-handoff' as const, authorization: 'not-established' as const,
      ...(sealed.splitManifest && { format: 'split-manifest', missingManagedFiles,
        dependencyState: missingManagedFiles ? 'missing-until-explicitly-restored' : 'sealed-assets-present' }),
      productionState: sealed.progress ? 'source-progress-only' : 'not-transferred', operationState: 'unknown', resumeAvailable: false };
  }

  async inspectReceivedPortableCopy(input: ReceiveStatus | { projectRoot: string; projectId: string; sha256: string; operationIds?: string[]; assetOffset?: number;
    latePackage?: { packagePath: string; sha256: string; shotOffset?: number; assetOffset?: number } }) {
    const request: Pick<Exclude<typeof input, ReceiveStatus>, 'sha256' | 'operationIds' | 'assetOffset' | 'latePackage'> =
      'command' in input ? { sha256: input.command.sha256 } : input;
    const root = 'command' in input
      ? this.resolveNewProjectRoot(await realpath(input.command.parentDirectory), input.command.projectName)
      : this.resolveProjectRoot(input.projectRoot);
    return this.coordinator.runExclusive(root, async () => {
      const { project } = await this.openReadOnly(root);
      if ('projectId' in input && project.id !== input.projectId) throw Error('Received project identity changed.');
      const { receipt, base } = await readPortableReceiveReceipt(root, project.id, request.sha256, true);
      if ('command' in input && receipt.receiveRequestSha256 !== receiveRequestDigest(input.command, input.receiveId, root, project.id))
        throw Error('Original receive request does not match this receipt.');
      const comparison = request.latePackage
        ? await comparePortableDependencies(root, project, base,
          await readPortableProjectSeal(request.latePackage.packagePath, request.latePackage.sha256),
          request.latePackage.shotOffset, request.latePackage.assetOffset) : undefined;
      const managedRead = base.splitManifest ? await createPortableManagedReadCache(root, base) : undefined;
      const sourceProgress = await inspectPortableProgress(root, project, base, managedRead);
      const managedDependencies = base.splitManifest ? await inspectPortableManagedPage(root, project, base, request.assetOffset, managedRead) : undefined;
      return { receipt, ...('command' in input && { projectRoot: root, receiveId: input.receiveId }),
        purpose: 'editable-handoff' as const, confirmed: ['local-package-and-receiver-id-match'], operationState: 'unknown',
        creativeKnowledge: portableCreativeKnowledge(base.project, project),
        originalOperations: (request.operationIds ?? []).map(operationId => ({ operationId, status: operationId === sourceProgress?.operationId ? 'source-progress-only' : 'unknown', next: 'query-original-owner-only' })),
        ...(sourceProgress && { sourceProgress }), ...(managedDependencies && { managedDependencies }),
        notStartedByReceipt: ['automatic-operation-replay', 'automatic-payment'], productionState: sourceProgress ? 'source-progress-only' : 'not-transferred',
        resumeAvailable: false, authorization: 'not-established', ...(comparison && { comparison }) };
    });
  }

  async restorePortableDependency(request: { projectRoot: string; projectId: string; sha256: string; assetId: string; assetFile: string }) {
    const assertIdle = () => {
      // The editor tracker is lexical. Prove there is NO tracked editor,
      // rather than guessing the active root from a possibly aliased path.
      if (!this.canRestorePortableDependency?.()) throw Error('Close all receiving editor sessions before restoring a managed file.');
    };
    assertIdle();
    const root = await canonicalPortableProjectRoot(this.resolveProjectRoot(request.projectRoot));
    return this.coordinator.runExclusive(root, async () => {
      assertIdle();
      const { project, upgradeSourceVersion } = await this.openReadOnly(root);
      if (upgradeSourceVersion) throw Error('请先保存为新版，再补回素材。');
      if (project.id !== request.projectId) throw Error('Received project identity changed.');
      const { base } = await readPortableReceiveReceipt(root, project.id, request.sha256, true);
      const guard = async () => {
        assertIdle();
        const saved = await this.openReadOnly(root);
        if (saved.upgradeSourceVersion || stableReceiptJson(saved.project) !== stableReceiptJson(project)) throw Error('Receiving Project changed.');
        await readPortableReceiveReceipt(root, project.id, request.sha256, true);
      };
      return restorePortableManagedAsset(root, project, base, request.assetId, request.assetFile, guard, assertIdle);
    });
  }

  private createCopySnapshot(project: Project, name: string, identity?: { id: string; timestamp: string }): Project {
    const timestamp = identity?.timestamp ?? this.now().toISOString();
    const portable = { ...project };
    delete portable.partSourceEvidence;
    delete portable.historicalRecoveryCopyReceipt;
    const id = identity?.id ?? this.createId();
    return ProjectSchema.parse({ ...portable, id, name, createdAt: timestamp, updatedAt: timestamp,
      editorialSequences: project.editorialSequences?.map(sequence => localTransitionReceipts(sequence, id)),
      assets: project.assets.map(asset => asset.kind === 'image' && asset.sha256
        ? { ...asset, importedImageOrigin: imageSourceIdentity(project.id, asset) } : asset) });
  }

  private async writeNewProject(projectRoot: string, snapshot: () => Project, copyFrom?: string,
    options?: { structureFiles?: boolean; requireAllAssets: boolean; commitGuard: () => void; verifyCopy?: (snapshot: Project) => Promise<void>;
      allowMissingAsset?: (relativePath: string) => boolean; writeGuard?: () => void; onOwnedDirectory?: (check: () => void) => void; ledger?: OwnedTreeLedger; publication?: EpisodePublicationEvidence | Omit<EpisodePublicationEvidence, 'sourceLedger'>;
      extraPaths?: string[] }): Promise<ProjectDocument> {
    options?.writeGuard?.();
    let assertOwned: (() => void) | undefined;
    if (options?.writeGuard) await this.fileSystem.createProjectTree(projectRoot, options.writeGuard, check => { assertOwned = check; options.onOwnedDirectory?.(check); }, options.ledger);
    else await this.fileSystem.createProjectTree(projectRoot);
    const guard = options?.writeGuard ? () => {
      if (!assertOwned) throw new OwnedDirectoryChangedError();
      assertOwned(); options.writeGuard!();
    } : undefined;
    try {
      guard?.();
      const project = snapshot();
      if (copyFrom) {
        // Publication may move each verified source file; logical aliases share that file.
        const paths = [...new Set([...project.assets.map(asset => asset.relativePath), ...(options?.extraPaths ?? [])])];
        if (options?.writeGuard) await this.fileSystem.copyProjectAssets(copyFrom, projectRoot, paths,
          options.requireAllAssets, options.allowMissingAsset, guard, options.publication);
        else await this.fileSystem.copyProjectAssets(copyFrom, projectRoot, paths, options?.requireAllAssets, options?.allowMissingAsset);
      }
      guard?.();
      let verify: (() => void) | undefined;
      const separated = options?.structureFiles ?? this.structureFiles;
      const text = separated
        ? await encodeProjectFile(projectRoot, project, guard ?? options?.commitGuard, undefined, options?.ledger, check => { verify = check; })
        : this.serialize(project);
      await options?.verifyCopy?.(project);
      guard?.();
      if (guard) await this.fileSystem.writeProjectFileAtomically(projectRoot,
        text, () => { assertOwned?.(); options!.commitGuard(); verify?.(); }, undefined, guard, assertOwned, options?.ledger);
      else await this.fileSystem.writeProjectFileAtomically(projectRoot, text,
        verify ? () => { options?.commitGuard(); verify?.(); } : options?.commitGuard);
      if (separated) this.separated.add(project);
      options?.ledger?.assertFinalizedFiles();
      return this.document(projectRoot, project);
    } catch (error) {
      if (options?.ledger) {
        if (!await options.ledger.cleanupWithin(projectRoot)) {
          const retained = options.ledger.retainedDocument;
          throw new OwnedDirectoryChangedError(retained ? '目标工程中有未核实的文件，已保留供核对：' + retained :
            '目标工程中有未知或未核实的残留，保留供核对。');
        }
        throw error;
      }
      if (guard) {
        if (error instanceof OwnedDirectoryChangedError || (error as NodeJS.ErrnoException).code === 'EEXIST')
          throw new OwnedDirectoryChangedError('目标工程中出现未知内容或身份变化，保留现场供核对。');
        if (!assertOwned) throw new OwnedDirectoryChangedError();
        assertOwned(); // Never delete an unknown replacement at the old spelling.
      }
      await this.fileSystem.removeNewProjectRoot(projectRoot).catch(() => undefined);
      throw error;
    }
  }

  /** Only offer the exact validated object we just opened to the editor. */
  offerOpened(document: ProjectDocument): ProjectDocument {
    const last = this.lastTrackedWrite;
    if (!last || last.project !== document.project || last.root !== document.projectRoot) return document;
    last.openToken = randomUUID();
    // The migrated project is exactly the one held for the one-shot handoff.
    // Revalidate only the envelope assembled by Main (including recents).
    const { project, ...header } = document;
    return { ...OpenedHeader.parse({ ...header, openToken: last.openToken }), project };
  }

  claimOpened(request: import('../../shared/recovery-api').OpenedTrackRequest) {
    const last = this.lastTrackedWrite;
    if (!last || !last.openToken || last.openToken !== request.openToken ||
        last.root !== request.projectRoot || last.project.id !== request.projectId) throw this.diskChanged(request.projectRoot);
    delete last.openToken;
    const check = () => {
      if (!this.fileSystem.matchesProjectVersion(last.root, last.version)) throw this.diskChanged(last.root);
    };
    check();
    return { project: last.project, check };
  }

  async open(rawProjectRoot: string, checkRead?: () => void): Promise<ProjectDocument> {
    const projectRoot = this.resolveProjectRoot(rawProjectRoot);
    const version = await this.fileSystem.projectFileVersion(projectRoot);
    const journal = this.borrowTrackedProjectForSave ? await this.fileSystem.projectJournal(projectRoot) : undefined;
    let disk: SavedFile | undefined;
    const document = await this.openReadOnly(rawProjectRoot, undefined, false, serialized => { disk = { serialized, journal }; });
    checkRead?.();
    this.onTrialOpen?.(document.projectRoot, document.upgradeSourceVersion);
    if (!document.upgradeSourceVersion || !this.onTrialOpen)
      await this.onProjectOpened?.(document.projectRoot, document.project);
    checkRead?.();
    if (disk && version && this.fileSystem.matchesProjectVersion(document.projectRoot, version)) {
      this.lastTrackedWrite = { disk, root: document.projectRoot, version, project: document.project };
    }
    return document;
  }

  /** An internal read owner may supply the exact bytes it has already pinned
   * from this root. Parsing, migration and projection rejection stay here. */
  async openReadOnly(rawProjectRoot: string, pinnedBytes?: Uint8Array, forUpgrade = false,
    capture?: (serialized: string) => void): Promise<ProjectDocument> {
    const projectRoot = this.resolveProjectRoot(rawProjectRoot);
    let serialized: string;
    try {
      serialized = pinnedBytes ? Buffer.from(pinnedBytes).toString('utf8') : await this.fileSystem.readProjectFile(projectRoot);
    } catch (error) {
      throw this.mapError('open', projectRoot, error);
    }

    let input: unknown;
    try {
      input = JSON.parse(serialized);
      capture?.(serialized);
    } catch (error) {
      throw new ProjectServiceError(
        'INVALID_JSON',
        projectRoot,
        `Cannot open project at ${projectRoot}: project.json contains invalid JSON.`,
        { cause: error },
      );
    }

    try {
      const sourceVersion = detectSchemaVersion(input);
      const project = migrateProject(await hydrateProjectFile(projectRoot, input, false, undefined, capture && this.trackedSaveEncoder));
      if (hasStructureFiles(input)) this.separated.add(project);
      this.assertNoCompositionProjection(projectRoot, project);
      const document = this.document(projectRoot, project, sourceVersion);
      // Production uses structural files and private trial recovery together.
      // Current-schema inline originals are old-layout too, not writable just
      // because they did not require a logical schema migration.
      const trial = document.migrated || (this.structureFiles && !!this.onTrialOpen);
      if (!hasStructureFiles(input) && (forUpgrade || trial))
        document.upgradeSourceVersion = createHash('sha256').update(serialized).digest('hex');
      if (this.onTrialOpen && trial && document.upgradeSourceVersion) this.trialSources.add(project);
      return document;
    } catch (error) {
      throw this.mapError('open', projectRoot, error);
    }
  }

  async save(
    rawProjectRoot: string,
    rawProject: Project,
    revision?: number,
  ): Promise<ProjectDocument> {
    const projectRoot = this.resolveProjectRoot(rawProjectRoot);
    return this.coordinator.runExclusive(projectRoot, () =>
      this.saveExclusive(
        projectRoot,
        rawProject,
        revision,
        undefined,
        undefined,
        true,
      ),
    );
  }

  private readonly saving = new WeakMap<EditorSaveOwner, SaveLane>();

  private staleSave(proof: ProjectTrackedSaveRequest) {
    const current = this.getCurrentProjectSnapshot?.(proof.projectRoot);
    return new ProjectServiceError(
      'PROJECT_SAVE_STALE_REVISION', proof.projectRoot,
      '该次保存请求已经过期，当前修改仍然保留。',
      { currentProject: current?.project, currentRevision: current?.revision },
    );
  }

  /** Freeze at admission, not after waiting for an earlier atomic replace. */
  async saveTracked(request: ProjectTrackedSaveRequest): Promise<ProjectTrackedSaveDocument> {
    const projectRoot = this.resolveProjectRoot(request.projectRoot);
    const proof = { ...request, projectRoot };
    const project = this.borrowTrackedProjectForSave?.(proof);
    if (!project) throw this.staleSave(proof);
    const owner = this.borrowSaveOwner?.(projectRoot);
    const save: AcceptedSave = { project, proof, owner, epoch: owner?.writeEpoch };
    if (!owner || !proof.receiptOnly) return this.writeAccepted(save);
    const lane = this.saving.get(owner);
    if (lane) {
      if (lane.active.epoch !== owner.writeEpoch || proof.revision <= lane.active.proof.revision ||
          (lane.pending && proof.revision <= lane.pending.save.proof.revision)) throw this.staleSave(proof);
      return new Promise((resolve, reject) => {
        if (lane.pending) lane.pending.reject(this.staleSave(lane.pending.save.proof));
        lane.pending = { save, resolve, reject };
      });
    }
    const created: SaveLane = { active: save };
    this.saving.set(owner, created);
    return this.advanceSave(owner, created);
  }

  private async advanceSave(owner: EditorSaveOwner, lane: SaveLane, previousVersion?: string): Promise<ProjectTrackedSaveDocument> {
    try {
      const result = await this.writeAccepted(lane.active, previousVersion, lane);
      const next = lane.pending;
      if (!next) this.saving.delete(owner);
      else if (!result.fileVersion || owner.revision !== lane.active.proof.revision) {
        this.saving.delete(owner);
        next.reject(this.diskChanged(next.save.proof.projectRoot));
      } else {
        lane.active = next.save;
        lane.pending = undefined;
        void this.advanceSave(owner, lane, result.fileVersion).then(next.resolve, next.reject);
      }
      return result;
    } catch (error) {
      this.saving.delete(owner);
      lane.pending?.reject(error);
      throw error;
    }
  }

  private writeAccepted({ project, proof, owner, epoch }: AcceptedSave, previousVersion?: string, lane?: SaveLane) {
    const { projectRoot } = proof;
    const check = () => {
      if (owner && (this.borrowSaveOwner?.(projectRoot) !== owner || owner.writeEpoch !== epoch)) throw this.staleSave(proof);
      if (this.borrowTrackedProjectForSave?.(proof) === project) return;
      const current = this.getCurrentProjectSnapshot?.(projectRoot);
      if (!owner || !proof.receiptOnly || !current || current.openInstanceId !== proof.openInstanceId ||
          current.project.id !== proof.projectId || current.revision <= proof.revision || owner.revision >= proof.revision) {
        throw this.staleSave(proof);
      }
    };
    return this.coordinator.runExclusive(projectRoot, async () => {
      check();
      const version = await this.fileSystem.projectFileVersion(projectRoot);
      if (previousVersion && previousVersion !== version) throw this.diskChanged(projectRoot);
      const last = this.lastTrackedWrite;
      const previous = last && this.pathService.same(last.root, projectRoot) ? last.project : undefined;
      let existingDocument: ProjectDocument;
      let disk: SavedFile | undefined;
      if (previous && last && version && last.version === version) {
        disk = last.disk;
        existingDocument = this.document(projectRoot, previous);
        if (!this.trialSources.has(previous)) await this.onProjectOpened?.(projectRoot, previous);
      } else {
        existingDocument = await this.open(projectRoot);
        if (this.lastTrackedWrite?.project === existingDocument.project) disk = this.lastTrackedWrite.disk;
      }
      this.assertSaveIdentity(projectRoot, existingDocument, project);
      return this.commitValidatedProject(
        projectRoot, project, proof.revision, 'explicit-save', { disk, lane, project: existingDocument.project, version, owner },
        check,
        true,
        undefined,
        proof.receiptOnly ? proof : undefined,
      );
    });
  }

  /** Read a saved snapshot and its media under the same per-Project lock, without opening an editor session. */
  async withSavedSnapshot<T>(rawProjectRoot: string, read: (document: ProjectDocument) => Promise<T>): Promise<T> {
    const projectRoot = this.resolveProjectRoot(rawProjectRoot);
    return this.coordinator.runExclusive(projectRoot, async () => read(await this.openReadOnly(projectRoot)));
  }

  async transact<T>(
    rawProjectRoot: string,
    operation: (transaction: ProjectTransaction) => Promise<T>,
    // A previously verified editor alias preserves the live-editor lock and
    // save notification; all disk I/O remains on rawProjectRoot.
    editorRoot?: string,
  ): Promise<T> {
    const projectRoot = this.resolveProjectRoot(rawProjectRoot);
    // Normal editor saves lock their exact lexical root. When the importer
    // uses a pinned physical root, hold both keys in a stable order. Different
    // spellings that resolve to the same key must never acquire it twice.
    const roots = [...new Set([projectRoot, ...(editorRoot ? [this.pathService.resolve(editorRoot)] : [])])].sort();
    const run = async () => {
      const owner = this.borrowSaveOwner?.(editorRoot ?? projectRoot);
      const version = await this.fileSystem.projectFileVersion(projectRoot);
      const existingDocument = await this.open(projectRoot);
      // Asset transactions may copy media before calling save.
      if (this.trialSources.has(existingDocument.project))
        throw new ProjectServiceError('SAVE_FAILED', projectRoot, '请先保存为新版，再导入素材。');
      const base = { project: existingDocument.project, version, owner };
      return operation({
        projectRoot,
        existingDocument,
        save: (project, revision, commitGuard) =>
          this.saveExclusive(
            projectRoot,
            project,
            revision,
            base,
            commitGuard,
            false,
            editorRoot,
          ),
      });
    };
    const lock = (index: number): Promise<T> => {
      const root = roots[index];
      return root ? this.coordinator.runExclusive(root, () => lock(index + 1)) : run();
    };
    return lock(0);
  }

  private async saveExclusive(
    projectRoot: string,
    rawProject: Project,
    revision?: number,
    knownBase?: SaveBase,
    commitGuard?: () => void,
    enforceAuthoritativeSnapshot = false,
    editorRoot?: string,
  ): Promise<ProjectDocument> {
    const base: SaveBase = knownBase ?? {
      owner: this.borrowSaveOwner?.(projectRoot),
      version: await this.fileSystem.projectFileVersion(projectRoot),
      project: (await this.open(projectRoot)).project,
    };
    // Close and switch save a full snapshot without going through the queued writer.
    if (!knownBase && this.lastTrackedWrite?.project === base.project) base.disk = this.lastTrackedWrite.disk;
    let project: Project;
    try {
      const previous = !enforceAuthoritativeSnapshot && knownBase?.owner?.project;
      project = (previous && tryParseImageAppend(previous, rawProject)) || ProjectSchema.parse(rawProject);
    } catch (error) {
      throw this.mapError('save', projectRoot, error);
    }

    this.assertSaveIdentity(projectRoot, base, project);
    const authoritativeGuard =
      enforceAuthoritativeSnapshot &&
      revision !== undefined &&
      this.getCurrentProjectSnapshot
        ? () =>
            this.assertAuthoritativeSaveSnapshot(
              projectRoot,
              project,
              revision,
            )
        : null;
    authoritativeGuard?.();
    const combinedCommitGuard =
      authoritativeGuard || commitGuard
        ? () => {
            authoritativeGuard?.();
            commitGuard?.();
          }
        : undefined;

    return this.commitValidatedProject(
      projectRoot, project, revision,
      enforceAuthoritativeSnapshot ? 'explicit-save' : 'transaction', base, combinedCommitGuard, false, editorRoot,
    );
  }

  private assertSaveIdentity(projectRoot: string, existingDocument: Pick<ProjectDocument, 'project'>, project: Project): void {
    if (existingDocument.project.id !== project.id) {
      throw new ProjectServiceError(
        'PROJECT_ID_MISMATCH',
        projectRoot,
        `Cannot save project at ${projectRoot}: project identity mismatch; the existing project ID is ${existingDocument.project.id}, but the incoming project ID is ${project.id}.`,
      );
    }
  }

  private async commitValidatedProject(
    projectRoot: string,
    project: Project,
    revision: number | undefined,
    source: ProjectSaveSource,
    base: SaveBase,
    commitGuard?: () => void,
    tracked = false,
    editorRoot?: string,
    receiptProof?: ProjectTrackedSaveRequest,
  ): Promise<ProjectTrackedSaveDocument> {
    try {
      this.assertNoCompositionProjection(projectRoot, project);
      const { project: previous, version, owner } = base;
      if (this.trialSources.has(previous))
        throw new ProjectServiceError('SAVE_FAILED', projectRoot, '请先在编辑器中保存为新版，原稿保持不变。');
      const liveRoot = editorRoot ?? projectRoot;
      if (owner?.recoveryOnly) throw this.diskChanged(projectRoot);
      if (owner && !areJsonValuesEqual(previous, owner.project)) throw this.diskChanged(projectRoot);
      const separated = this.separated.has(previous);
      // Pin I/O to the physical directory. All local instances and aliases share
      // the short replacement lease, including writers without an editor.
      const physicalRoot = await realpath(projectRoot);
      const checkOwner = () => {
        if (this.borrowSaveOwner?.(liveRoot) !== owner) throw this.diskChanged(projectRoot);
        if (!owner) return;
        if (!owner.directory || !this.pathService.same(physicalRoot, owner.directory.root)) throw this.diskChanged(projectRoot);
        try { owner.directory.check(); } catch { throw this.diskChanged(projectRoot); }
      };
      checkOwner();
      const release = await claimLocalProfileLease('project-save', this.pathService.comparisonKey(physicalRoot)).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE')
          throw new ProjectServiceError('PROJECT_SAVE_STALE_REVISION', projectRoot, '其他窗口正在保存这个工程。请稍后重试。');
        throw error;
      });
      let installedVersion: string | undefined;
      try {
        let verify: (() => void) | undefined;
        const serialized = separated
          ? await encodeProjectFile(physicalRoot, project, () => { checkOwner(); commitGuard?.(); },
            tracked ? this.trackedSaveEncoder : undefined, undefined, check => { verify = check; })
          : tracked ? this.trackedSaveEncoder.encode(project) : this.serialize(project);
        await this.fileSystem.writeProjectFileAtomically(physicalRoot, serialized, journal => {
          commitGuard?.();
          checkOwner();
          verify?.();
          if (!version || !this.fileSystem.matchesProjectVersion(physicalRoot, version) ||
            (!this.pathService.same(liveRoot, physicalRoot) && !this.fileSystem.matchesProjectVersion(liveRoot, version)))
            throw this.diskChanged(projectRoot);
          // The first write of each lane also needs the exact opened/installed
          // bytes unless the independent NTFS journal still proves their identity.
          const queued = base.lane?.installedBytes;
          if (queued !== undefined || (source === 'explicit-save' && (!journal || journal !== base.disk?.journal))) {
            const expected = queued ?? base.disk?.serialized;
            if (expected === undefined) throw this.diskChanged(projectRoot);
            try {
              const bytes = readFileSync(this.fileSystem.projectFilePath(physicalRoot));
              if (!bytes.equals(Buffer.from(expected))) throw this.diskChanged(projectRoot);
            } catch { throw this.diskChanged(projectRoot); }
          }
        }, (installed, journal) => {
          if (base.lane) base.lane.installedBytes = serialized;
          // A transaction may restore its original document after a downstream failure.
          installedVersion = installed;
          base.version = installed;
          base.project = project;
          if (separated) this.separated.add(project);
          if (tracked) this.lastTrackedWrite = { disk: { serialized, journal }, root: projectRoot, version: installed, project };
        }, undefined, undefined, undefined, source === 'explicit-save' && !!base.disk?.journal);
      } finally {
        await release();
      }
      let savedPerformanceIssues: void | SavedPerformanceIssue[] = undefined;
      try {
        savedPerformanceIssues = await this.onProjectSaved?.(projectRoot, project, revision, {
          source, previous, ...(editorRoot ? { editorRoot } : {}), ...(owner !== undefined && { owner }),
        });
      } catch (error) {
        this.onPostSaveError(error);
      }
      if (tracked && receiptProof) {
        const nextUpdateToken = this.getTrackedUpdateToken?.({
          projectRoot,
          projectId: project.id,
          openInstanceId: receiptProof.openInstanceId,
          revision: receiptProof.revision,
        });
        return {
          ...this.document(projectRoot, project),
          ...(savedPerformanceIssues?.length && { savedPerformanceIssues }),
          ...(installedVersion ? { fileVersion: installedVersion } : {}),
          ...(nextUpdateToken ? { nextUpdateToken } : {}),
        };
      }
      // Return a detached result to callers, not the borrowed Main snapshot.
      return { ...this.document(projectRoot, tracked ? structuredClone(project) : project),
        ...(savedPerformanceIssues?.length && { savedPerformanceIssues }) };
    } catch (error) {
      if (error instanceof AtomicWriteCommitRejectedError) {
        if (error.cause instanceof ProjectServiceError) {
          throw error.cause;
        }
        throw error;
      }
      throw this.mapError('save', projectRoot, error);
    }
  }

  private assertNoCompositionProjection(projectRoot: string, project: Project): void {
    if (project.shots.some(shot => shot.projectedCompositionId)) {
      throw new ProjectServiceError('INVALID_PROJECT', projectRoot, '临时合成投影视图不能保存为项目镜头。');
    }
  }

  private diskChanged(root: string): ProjectServiceError {
    return new ProjectServiceError('PROJECT_SAVE_STALE_REVISION', root,
      '磁盘上的工程已经变化，当前修改已保留。请先另存副本，再打开最新版本核对。');
  }

  private assertAuthoritativeSaveSnapshot(
    projectRoot: string,
    project: Project,
    revision: number,
    expectedOpenInstanceId?: number,
  ): void {
    const snapshot = this.getCurrentProjectSnapshot?.(projectRoot);
    if (!snapshot) {
      throw new ProjectServiceError(
        'PROJECT_SAVE_STALE_REVISION',
        projectRoot,
        `Cannot save revision ${revision} at ${projectRoot}: Main Process has no authoritative project snapshot. Refresh or reopen the project and retry.`,
      );
    }
    const currentProject = ProjectSchema.parse(snapshot.project);
    if (currentProject.id !== project.id) {
      throw new ProjectServiceError(
        'PROJECT_ID_MISMATCH',
        projectRoot,
        `Cannot save project at ${projectRoot}: Main Process is tracking a different project identity.`,
        {
          currentProject,
          currentRevision: snapshot.revision,
        },
      );
    }
    if (
      (expectedOpenInstanceId !== undefined &&
        snapshot.openInstanceId !== expectedOpenInstanceId) ||
      snapshot.revision !== revision ||
      !projectsEqual(currentProject, project)
    ) {
      throw new ProjectServiceError(
        'PROJECT_SAVE_STALE_REVISION',
        projectRoot,
        `Cannot save revision ${revision} at ${projectRoot}: the authoritative revision is ${snapshot.revision}. Refresh and retry without discarding newer changes.`,
        {
          currentProject,
          currentRevision: snapshot.revision,
        },
      );
    }
  }

  /**
   * Joins a trusted parent directory with an untrusted bare project name.
   *
   * Path traversal (`..`), embedded separators, Windows reserved device names,
   * and forbidden characters are rejected before the join. After the join the
   * resulting basename is compared against the expected directory name, which
   * proves the project root stays directly inside the parent directory.
   */
  private resolveNewProjectRoot(
    rawParentDirectory: string,
    rawProjectName: string,
    extension = PROJECT_ROOT_EXTENSION,
  ): string {
    const trimmedParent = rawParentDirectory.trim();
    if (!trimmedParent) {
      throw new ProjectServiceError(
        'INVALID_PROJECT_ROOT',
        rawParentDirectory,
        'Cannot create project: the parent directory must not be empty.',
      );
    }
    const parentDirectory = this.pathService.resolve(trimmedParent);
    const projectName = rawProjectName.trim();
    const issue = projectNameIssue(projectName);
    if (issue) {
      throw new ProjectServiceError(
        'INVALID_PROJECT_ROOT',
        parentDirectory,
        `Cannot create project in ${parentDirectory}: the project name is rejected (${issue}).`,
      );
    }
    const expectedDirectoryName = `${projectName}${extension}`;
    const projectRoot = this.pathService.join(
      parentDirectory,
      expectedDirectoryName,
    );
    if (
      this.pathService.basename(projectRoot) !== expectedDirectoryName ||
      !this.pathService.same(
        this.pathService.dirname(projectRoot),
        parentDirectory,
      )
    ) {
      throw new ProjectServiceError(
        'INVALID_PROJECT_ROOT',
        parentDirectory,
        `Cannot create project in ${parentDirectory}: the project name escapes the selected parent directory.`,
      );
    }
    return projectRoot;
  }

  private resolveProjectRoot(rawProjectRoot: string): string {
    const trimmedRoot = rawProjectRoot.trim();
    const projectRoot = this.pathService.resolve(trimmedRoot || '.');
    if (
      !trimmedRoot ||
      !this.pathService
        .basename(projectRoot)
        .toLowerCase()
        .endsWith('.pandastage')
    ) {
      throw new ProjectServiceError(
        'INVALID_PROJECT_ROOT',
        projectRoot,
        `Project path must end with .pandastage: ${projectRoot}`,
      );
    }
    return projectRoot;
  }

  private document(
    projectRoot: string,
    project: Project,
    sourceVersion: DetectedSchemaVersion = PROJECT_SCHEMA_VERSION,
  ): ProjectDocument {
    return {
      projectRoot,
      projectFilePath: this.fileSystem.projectFilePath(projectRoot),
      project,
      migrated: sourceVersion !== PROJECT_SCHEMA_VERSION,
      sourceVersion,
    };
  }

  private serialize(project: Project): string {
    return `${JSON.stringify(project, null, 2)}\n`;
  }

  private mapError(
    operation: 'create' | 'open' | 'save',
    projectRoot: string,
    error: unknown,
  ): ProjectServiceError {
    if (error instanceof ProjectServiceError) return error;
    if (error instanceof ProjectRootAlreadyExistsError) {
      return new ProjectServiceError(
        'PROJECT_ALREADY_EXISTS',
        projectRoot,
        `Cannot create project at ${projectRoot}: the target directory already exists.`,
        { cause: error },
      );
    }
    if (error instanceof ProjectFileNotFoundError) {
      return new ProjectServiceError(
        operation === 'open'
          ? 'PROJECT_FILE_NOT_FOUND'
          : 'PROJECT_NOT_FOUND',
        projectRoot,
        `Cannot ${operation} project at ${projectRoot}: project.json does not exist.`,
        { cause: error },
      );
    }
    if (error instanceof UnsupportedSchemaVersionError) {
      return new ProjectServiceError(
        'UNSUPPORTED_VERSION',
        projectRoot,
        `Cannot open project at ${projectRoot}: ${error.message}`,
        { cause: error },
      );
    }
    if (error instanceof ZodError) {
      return new ProjectServiceError(
        'INVALID_PROJECT',
        projectRoot,
        `Cannot ${operation} project at ${projectRoot}: project data failed schema validation (${error.issues[0]?.path.join('.') || 'root'}).`,
        { cause: error },
      );
    }

    const nodeCode = (error as NodeJS.ErrnoException).code;
    if (nodeCode === 'ENOENT' || nodeCode === 'ENOTDIR') {
      return new ProjectServiceError(
        'PROJECT_NOT_FOUND',
        projectRoot,
        `Cannot ${operation} project at ${projectRoot}: the project directory or project.json does not exist.`,
        { cause: error },
      );
    }
    if (nodeCode === 'EACCES' || nodeCode === 'EPERM' || nodeCode === 'EROFS') {
      return new ProjectServiceError(
        'PROJECT_NOT_WRITABLE',
        projectRoot,
        `Cannot ${operation} project at ${projectRoot}: the project directory is not writable.`,
        { cause: error },
      );
    }
    const code: ProjectErrorCode =
      operation === 'create'
        ? 'CREATE_FAILED'
        : operation === 'open'
          ? 'OPEN_FAILED'
          : 'SAVE_FAILED';
    return new ProjectServiceError(
      code,
      projectRoot,
      `Cannot ${operation} project at ${projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function projectsEqual(left: Project, right: Project): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
