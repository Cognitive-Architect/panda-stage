import { checkPackagedImageTransfer, reviewedLibraryProjectDigest, sealReviewedLibraryMedia } from './resource-library-review-seal';
import { nativeLibraryDefinitions } from '../../domain/services/NativeResourceLibraryInstallation';
import { resolveCharacterPartVisualSource, type AdaptivePartsCharacter } from '../../domain/models/character';
import { ProjectSchema, type Project } from '../../domain/models/project';
import { randomUUID, createHash } from 'node:crypto';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { lstat, mkdir, realpath, rename } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { defaultLibraryVersion, ResourceLibraryEntrySchema as EntrySchema, ResourceLibraryVersionSchema as VersionSchema, type ResourceLibraryPurgePlanSchema, type ResourceLibraryResourceKind, type ResourcePackagePreview, type TrialPartSelection, type TrialPublicationPreview } from '../../shared/resource-library-api';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { buildProjectResourceImportCatalog } from '../../domain/services/ProjectResourceImportPlanner';
import { selectLibraryTrialParts } from '../../domain/services/ResourceLibraryTrialSelection';
import { packLibraryResource } from '../../domain/services/ResourceLibraryCharacterPackage';
import { assertLibraryImageTransfer, readImageSourceEvidence } from '../../domain/services/PartSourceEvidenceService';
import { ProjectFileNotFoundError, ProjectFileSystemService } from './ProjectFileSystemService';
import { queryWindowsFileAvailability } from './windows-volume';
import { ArsenalResultLocationUnavailable } from './arsenal-durable-placements';
import { resolveProjectAssetPath } from './project-asset-path';
import { ProjectOperationCoordinator } from './ProjectOperationCoordinator';
import type { ProjectService } from './ProjectService';

const CatalogSchema = z.strictObject({ format: z.literal('panda-resource-library-v1'), entries: z.array(EntrySchema) })
  .refine(catalog => new Set(catalog.entries.map(entry => entry.id)).size === catalog.entries.length &&
    new Set(catalog.entries.flatMap(entry => entry.versions.map(version => version.id))).size ===
    catalog.entries.reduce((sum, entry) => sum + entry.versions.length, 0));
type Entry = z.infer<typeof EntrySchema>;
type PurgePlan = z.infer<typeof ResourceLibraryPurgePlanSchema>;
const KnownProjectsSchema = z.array(z.string().refine(value => path.isAbsolute(value)));

// The async resolver uses the OS-native canonical path. Node's synchronous
// JS realpath may keep a Windows short-name component even for the same
// file, so compare native canonical spellings just like shelf destination
// pins. The stat identity witness below remains mandatory.
const foldLibraryPath = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;
const matchesLibraryPath = (file: string, canonical: string) =>
  foldLibraryPath(realpathSync.native(file)) === foldLibraryPath(canonical);

/** Cheap native identity witnesses; never reopen the retained old catalog
 * after a location/selection change during an async read. */
function libraryPathVersion(file: string, kind: 'directory' | 'file') {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return undefined;
  // Match the formal selected-source publication witness. Never resolve
  // a file leaf synchronously: a provider may have evicted it before the
  // initial async locality observation, or since the last verified read.
  const canonical = kind === 'directory' ? matchesLibraryPath(file, file)
    : foldLibraryPath(path.join(realpathSync.native(path.dirname(file)), path.basename(file))) === foldLibraryPath(file);
  if (!canonical || (kind === 'directory' ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n))
    throw new ArsenalResultLocationUnavailable();
  return kind === 'directory' ? [info.dev, info.ino].join(':') :
    [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}
type LibraryFilters = { search?: string; category?: string; tag?: string; favoriteOnly?: boolean; includeRetired?: boolean };
type LibraryRead = { entries: Entry[]; assertCurrent(): void };

const LOCK_DIRECTORY = '.panda-resources';
const PACKAGES_DIRECTORY = 'versions';

function isWithin(root: string, child: string) {
  const relative = path.relative(root, child);
  return relative === '' || !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function assertRealDirectory(directory: string, parent: string, create: boolean) {
  if (create) {
    try { await mkdir(directory); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || !isWithin(parent, await realpath(directory))) {
    throw new Error('资源库目录已移动或不是可信的本地目录。');
  }
}

/** Owns explicit publication and portable catalog metadata; projects never depend on this location. */
export class LocalResourceLibraryService {
  private readonly operations = new ProjectOperationCoordinator();
  // Record only roots reached through the installed location resolver, not
  // arbitrary folder names. No scan of unselected published packages.
  private readonly movedResultRoots = new Set<string>();

  constructor(private readonly projectService: ProjectService,
    private readonly fileSystem: ProjectFileSystemService = new ProjectFileSystemService(),
    private readonly createId: () => string = randomUUID,
    private readonly now: () => Date = () => new Date(),
    private readonly preferencesRoot?: string,
    private readonly resolveStorageDirectory: (source: string) => string = source => source) {}

  private async preferencesDirectory(name: 'resource-library-location-v1' | 'resource-library-projects-v1', create: boolean) {
    if (!this.preferencesRoot) return null;
    // User data may be reached through a Windows short path or a relocated parent.
    // Check children against the canonical parent, still rejecting redirected children.
    const parent = await realpath(this.preferencesRoot);
    const directory = path.join(parent, name);
    await assertRealDirectory(directory, parent, create);
    return directory;
  }

  async rememberDirectory(directory: string) {
    const root = await this.preferencesDirectory('resource-library-location-v1', true);
    if (!root) return;
    await this.fileSystem.writeProjectFileAtomically(root, JSON.stringify({ directory: await realpath(directory) }));
  }

  async knownDirectory(): Promise<string | null> {
    try {
      const root = await this.preferencesDirectory('resource-library-location-v1', false);
      if (!root) return null;
      const info = await lstat(this.fileSystem.projectFilePath(root));
      if (!info.isFile() || info.isSymbolicLink()) return null;
      const parsed = z.strictObject({ directory: z.string().min(1) }).parse(JSON.parse(await this.fileSystem.readProjectFile(root)));
      return parsed.directory === path.resolve(parsed.directory) ? parsed.directory : null;
    } catch {
      return null;
    }
  }

  private async projectRegistry(entryId: string, create: boolean) {
    const registry = await this.preferencesDirectory('resource-library-projects-v1', create);
    if (!registry) return null;
    const root = path.join(registry, z.uuid().parse(entryId));
    await assertRealDirectory(root, registry, create);
    return root;
  }

  private async registryRead(root: string) {
    const info = await lstat(this.fileSystem.projectFilePath(root));
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('无法读取已登记的工程。');
    return KnownProjectsSchema.parse(JSON.parse(await this.fileSystem.readProjectFile(root)));
  }

  async knownProjectRoots(entryId: string) {
    return this.projectRegistry(entryId, false).then(root => root ? this.registryRead(root) : null).catch(() => null);
  }

  async rememberProject(entryId: string, projectRoot: string) {
    const root = await this.projectRegistry(entryId, true);
    if (!root) return;
    const project = await realpath(projectRoot);
    await this.operations.runExclusive(root, async () => {
      const previous = await this.registryRead(root).catch((error): string[] => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      });
      if (!previous.includes(project)) await this.fileSystem.writeProjectFileAtomically(root, JSON.stringify([...previous, project]));
    });
  }

  private async root(parent: string, create = false) {
    const source = await realpath(parent);
    const canonical = this.resolveStorageDirectory(source);
    const root = path.join(canonical, LOCK_DIRECTORY);
    await assertRealDirectory(root, canonical, create);
    if (source !== canonical) this.movedResultRoots.add(root);
    return root;
  }

  private async assertLocalResult(root: string, file: string) {
    if (this.movedResultRoots.has(root) && await queryWindowsFileAvailability(file) !== 'local')
      throw new ArsenalResultLocationUnavailable();
  }

  private async read(root: string): Promise<z.infer<typeof CatalogSchema>> {
    try {
      const info = await lstat(this.fileSystem.projectFilePath(root));
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('不能打开被重定向的资源库索引。');
      await this.assertLocalResult(root, this.fileSystem.projectFilePath(root));
      return CatalogSchema.parse(JSON.parse(await this.fileSystem.readProjectFile(root)));
    } catch (error) {
      if (error instanceof ProjectFileNotFoundError || (error as NodeJS.ErrnoException).code === 'ENOENT')
        return { format: 'panda-resource-library-v1', entries: [] };
      throw error;
    }
  }

  private async write(root: string, entries: Entry[]) {
    await this.fileSystem.writeProjectFileAtomically(root, JSON.stringify(CatalogSchema.parse({
      format: 'panda-resource-library-v1', entries,
    })));
  }

  private async describeTrial(sourceRoot: string, project: Project, characterId: string, selection: TrialPartSelection, previous: Project | undefined) {
    const previousVersionId = previous?.id ?? null;
    const { staged, ...description } = selectLibraryTrialParts(project, characterId, selection);
    const packaged = await sealReviewedLibraryMedia(sourceRoot, packLibraryResource(staged, { kind: 'character', id: characterId }, project.id, project.updatedAt));
    assertLibraryImageTransfer(project, packaged.assets);
    const base = previous ?? project;
    const actor = base.characters.find(row => row.id === characterId);
    const candidate = packaged.characters.find(row => row.id === characterId);
    if (actor?.mode !== 'adaptive-parts' || candidate?.mode !== 'adaptive-parts') throw Error('前版角色不是兼容的分件装配。');
    const before = new Map(actor.parts.map(part => [part.partId, part]));
    const after = new Map(candidate.parts.map(part => [part.partId, part]));
    const partIdentity = (from: Project, owner: AdaptivePartsCharacter, part: typeof actor.parts[number]) => {
      const source = resolveCharacterPartVisualSource(part);
      const chain: NonNullable<AdaptivePartsCharacter['bones']> = [];
      let bone = owner.bones?.find(row => row.partId === part.partId);
      while (bone && !chain.some(row => row.id === bone!.id)) {
        chain.push(bone);
        bone = owner.bones?.find(row => row.id === bone!.parentBoneId);
      }
      return stableReceiptJson([part, source.kind === 'image' ? from.assets.find(asset => asset.id === source.assetId)?.sha256 : null, chain]);
    };
    const versionChanges: TrialPublicationPreview['versionChanges'] = [];
    for (const [partId, part] of after) {
      const old = before.get(partId);
      if (!old || partIdentity(base, actor, old) !== partIdentity(packaged, candidate, part))
        versionChanges.push({ partId, name: part.displayName ?? '部件', status: old ? 'changed' : 'added' });
    }
    for (const [partId, part] of before) if (!after.has(partId))
      versionChanges.push({ partId, name: part.displayName ?? '部件', status: 'removed' });
    const digest = createHash('sha256').update(stableReceiptJson({ selection, previous, packaged })).digest('hex');
    const trialPreview: TrialPublicationPreview = { ...description, characterId, selection, previousVersionId, digest,
      dependencyCount: packaged.assets.length, versionChanges };
    return { staged, trialPreview, pins: new Map(packaged.assets.map(asset => [asset.id, asset.sha256!])) };
  }

  private async readPreviousTrial(directory: string, entry: Entry | undefined) {
    const version = defaultLibraryVersion(entry);
    if (!entry || !version) return undefined;
    const source = await this.resolveVersion(directory, entry.id, version.id);
    return source.reviewedProject ?? (await this.projectService.openReadOnly(source.projectRoot)).project;
  }

  async previewTrial(input: { libraryDirectory: string; sourceProjectRoot: string; characterId: string; selection: TrialPartSelection; expectedProject: Project }) {
    const sourceRoot = await realpath(input.sourceProjectRoot);
    const catalog = await this.list(input.libraryDirectory, { includeRetired: true });
    return this.projectService.withSavedSnapshot(sourceRoot, async ({ project }) => {
      if (JSON.stringify(project) !== JSON.stringify({ ...input.expectedProject, updatedAt: project.updatedAt }))
        throw Error('请先保存当前工程，再核对试装选件。');
      const entry = catalog.find(row => row.sourceProjectId === project.id && row.definitionId === input.characterId && row.kind === 'character');
      if (entry?.retired) throw Error('请先恢复已退役的条目。');
      return (await this.describeTrial(sourceRoot, project, input.characterId, input.selection, await this.readPreviousTrial(input.libraryDirectory, entry))).trialPreview;
    });
  }

  /** The same saved native closure used by publication, inspected without
   * creating a package or reading original media bytes. The size is the
   * current stat evidence, not a promise of future content or usage rights. */
  async previewResource(input: { sourceProjectRoot: string; resource: { kind: ResourceLibraryResourceKind; id: string };
    expectedProject: Project; offset?: number }): Promise<ResourcePackagePreview> {
    const sourceRoot = await realpath(input.sourceProjectRoot);
    return this.projectService.withSavedSnapshot(sourceRoot, async ({ project }) => {
      if (JSON.stringify(project) !== JSON.stringify({ ...input.expectedProject, updatedAt: project.updatedAt }))
        throw Error('请先保存当前工程，再核对资源包。');
      const packed = packLibraryResource(project, input.resource, project.id, project.updatedAt);
      const sizes = new Map<string, number>();
      const rows: ResourcePackagePreview['assets'] = [];
      let missing = 0, unverified = 0, restricted = 0;
      for (const asset of packed.assets) {
        const distribution = asset.kind === 'image'
          ? readImageSourceEvidence(project, asset.id, 'external-distribution').status : 'unknown';
        if (distribution === 'restricted') restricted++;
        let availability: ResourcePackagePreview['assets'][number]['availability'] = 'unverified';
        let bytes: number | undefined;
        try {
          const source = asset.relativePath.includes(':') ? null : await resolveProjectAssetPath(sourceRoot, asset.relativePath,
            { preserveMissingErrors: true, preservePermissionErrors: true });
          if (source && await queryWindowsFileAvailability(source) === 'local') {
            const stat = await lstat(source);
            if (stat.isFile() && !stat.isSymbolicLink()) { availability = 'available'; bytes = stat.size; sizes.set(asset.relativePath, bytes); }
          }
        } catch (error) {
          if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) availability = 'missing';
        }
        if (availability === 'missing') missing++;
        if (availability === 'unverified') unverified++;
        rows.push({ assetId: asset.id, name: asset.name, relativePath: asset.relativePath, availability, ...(bytes !== undefined && { bytes }), distribution });
      }
      const offset = input.offset ?? 0;
      return { resource: input.resource, name: packed.name, sourceName: project.name,
        metadataBytes: Buffer.byteLength(JSON.stringify(packed)), availableAssetBytes: [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0),
        total: rows.length, missing, unverified, restricted, offset, assets: rows.slice(offset, offset + 48) };
    });
  }

  async publishCharacter(input: { libraryDirectory: string; sourceProjectRoot: string; characterId: string;
    entryId?: string; category?: string; tags?: readonly string[]; requestId?: string; expectedProject?: Project; pendingReview?: true; trial?: { selection: TrialPartSelection; expectedDigest: string } }) {
    return this.publishResource({ ...input, resource: { kind: 'character', id: input.characterId } });
  }

  async publishResource(input: { libraryDirectory: string; sourceProjectRoot: string; resource: { kind: ResourceLibraryResourceKind; id: string };
    entryId?: string; category?: string; tags?: readonly string[]; requestId?: string; expectedProject?: Project; pendingReview?: true; trial?: { selection: TrialPartSelection; expectedDigest: string } }) {
    const sourceRoot = await realpath(input.sourceProjectRoot);
    const parent = await realpath(input.libraryDirectory);
    if (isWithin(sourceRoot, parent) || isWithin(sourceRoot, this.resolveStorageDirectory(parent))) throw new Error('资源库不能放在正在发布的项目目录内。');
    const root = await this.root(parent, true);
    return this.operations.runExclusive(root, () => this.projectService.withSavedSnapshot(sourceRoot, async document => {
      const project = document.project;
      const catalog = await this.read(root);
      const requested = input.entryId ? catalog.entries.find(entry => entry.id === input.entryId) :
        catalog.entries.find(entry => entry.sourceProjectId === project.id && entry.definitionId === input.resource.id && entry.kind === input.resource.kind);
      if ((input.entryId && !requested) || (requested &&
        (requested.sourceProjectId !== project.id || requested.definitionId !== input.resource.id || requested.kind !== input.resource.kind))) {
        throw new Error('所选版本条目不属于当前项目中的资源。');
      }
      if (input.trial && (!input.pendingReview || input.resource.kind !== 'character')) throw Error('试装选件只能发布为待认可角色版本。');
      if (input.pendingReview && input.resource.kind !== 'character') throw new Error('仅支持已保存的角色版本待认可。');
      if (input.requestId) {
        const issued = catalog.entries.find(entry => entry.versions.some(version => version.requestId === input.requestId));
        if (issued) {
          if (issued.id !== requested?.id) throw new Error('发布请求编号已被其他资源使用。');
          const prior = issued.versions.find(version => version.requestId === input.requestId)!;
          if (!!prior.review !== !!input.pendingReview || prior.trial?.digest !== input.trial?.expectedDigest ||
              (prior.trial && stableReceiptJson(prior.trial.selection) !== stableReceiptJson(input.trial?.selection))) throw new Error('发布请求编号已用于另一种版本流程。');
          return { entry: issued, version: prior };
        }
      }
      if (input.expectedProject && JSON.stringify(project) !== JSON.stringify({ ...input.expectedProject, updatedAt: project.updatedAt })) {
        throw new Error('请先保存当前工程，再发布资源。');
      }
      if (requested?.retired) throw new Error('请先恢复已退役的条目，再发布新版本。');
      const previous = defaultLibraryVersion(requested);
      const trial = input.trial && await this.describeTrial(sourceRoot, project, input.resource.id, input.trial.selection, await this.readPreviousTrial(input.libraryDirectory, requested));
      if (trial && trial.trialPreview.digest !== input.trial!.expectedDigest) throw Error('试装选件或前版已变化，请重新预览。');
      let version = VersionSchema.parse({ id: this.createId(), publishedAt: this.now().toISOString(),
        ...(input.requestId && { requestId: input.requestId }), ...(input.pendingReview && {
          review: 'pending', ...(previous && { previousVersionId: previous.id }), ...(trial && { trial: trial.trialPreview }),
        }) });
      const packed = packLibraryResource(trial?.staged ?? project, input.resource, version.id, version.publishedAt);
      const snapshot = trial ? { ...packed, assets: packed.assets.map(asset => ({ ...asset, sha256: trial.pins.get(asset.id)! })) } : packed;
      // Check the actual portable dependencies, including nested Graphic art, before any bytes are copied.
      assertLibraryImageTransfer(project, snapshot.assets);
      let entry = EntrySchema.parse({ id: requested?.id ?? this.createId(), kind: input.resource.kind,
        name: requested?.name ?? snapshot.name, category: input.category ?? requested?.category ?? (input.resource.kind === 'character' ? '角色' : ''),
        tags: input.tags ?? requested?.tags ?? [], favorite: requested?.favorite ?? false,
        sourceProjectId: project.id, definitionId: input.resource.id, versions: [...requested?.versions ?? [], version],
      });
      await this.rememberProject(entry.id, sourceRoot);
      const packages = path.join(root, PACKAGES_DIRECTORY);
      await assertRealDirectory(packages, root, true);
      const versionRoot = path.join(packages, `${version.id}.pandastage`);
      await this.fileSystem.createProjectTree(versionRoot);
      try {
        await this.fileSystem.copyProjectAssets(sourceRoot, versionRoot, snapshot.assets.map(asset => asset.relativePath), true);
        const packaged = input.pendingReview ? await sealReviewedLibraryMedia(versionRoot, snapshot) : snapshot;
        await checkPackagedImageTransfer(versionRoot, project, packaged, !!input.pendingReview);
        await this.fileSystem.writeProjectFileAtomically(versionRoot, JSON.stringify(packaged));
        if (input.pendingReview) {
          const intendedDigest = reviewedLibraryProjectDigest(ProjectSchema.parse(packaged));
          const saved = (await this.projectService.openReadOnly(versionRoot)).project;
          if (reviewedLibraryProjectDigest(saved) !== intendedDigest || saved.assets.some(asset => !asset.sha256))
            throw new Error('写入后的试装结构与本次发布不符；未登记版本。');
          await sealReviewedLibraryMedia(versionRoot, saved);
          // Project-specific notes deliberately are not copied into a
          // portable Project. Preserve only current exact source denials in
          // the reviewed release, never make an allowed note portable.
          const declarations = new Map((project.partSourceEvidence ?? []).filter(note => note.projectId === project.id)
            .map(note => [note.assetId + '/' + note.version + '/' + note.declaration.use, note.declaration.decision]));
          const restrictedArtworkUses = saved.assets.flatMap(asset => {
            if (asset.kind !== 'image' || !asset.sha256) return [];
            return (['project-use', 'adaptation'] as const).flatMap(use =>
              declarations.get(asset.id + '/' + asset.sha256 + '/' + use) === 'restricted'
                ? [{ assetId: asset.id, sha256: asset.sha256!, use }] : []);
          });
          version = VersionSchema.parse({ ...version, reviewedDigest: intendedDigest,
            ...(restrictedArtworkUses.length && { restrictedArtworkUses }) });
          entry = EntrySchema.parse({ ...entry, versions: [...requested?.versions ?? [], version] });
        }
        await this.write(root, [...catalog.entries.filter(row => row.id !== entry.id), entry]);
      } catch (error) {
        await this.fileSystem.removeNewProjectRoot(versionRoot).catch(() => undefined);
        throw error;
      }
      return { entry, version };
    }));
  }

  async decideVersion(directory: string, entryId: string, versionId: string, decision: 'approved' | 'rejected') {
    const root = await this.root(directory);
    return this.operations.runExclusive(root, async () => {
      const catalog = await this.read(root);
      const entry = catalog.entries.find(row => row.id === entryId);
      const version = entry?.versions.find(row => row.id === versionId);
      if (!entry || entry.retired || entry.kind !== 'character' || !version?.review)
        throw new Error('找不到可决定的角色试装版本。');
      if (version.review !== decision && version.review !== 'pending') throw new Error('版本决定已经改变。');
      if (decision === 'approved') await this.resolveVersion(directory, entryId, versionId);
      if (version.review === decision) return entry;
      const updated = EntrySchema.parse({ ...entry,
        versions: entry.versions.map(row => row.id === versionId ? { ...row, review: decision } : row) });
      await this.write(root, catalog.entries.map(row => row.id === entryId ? updated : row));
      return updated;
    });
  }

  private async readList(directory: string, filters: LibraryFilters): Promise<LibraryRead> {
    const canonical = await realpath(directory);
    const sourceVersion = libraryPathVersion(canonical, 'directory');
    const storage = this.resolveStorageDirectory(canonical);
    const root = path.join(storage, LOCK_DIRECTORY);
    const rootVersion = libraryPathVersion(root, 'directory');
    const catalogPath = this.fileSystem.projectFilePath(root);
    const catalogVersion = libraryPathVersion(catalogPath, 'file');
    const assertCurrent = () => {
      try {
        const requested = statSync(directory, { bigint: true });
        // Even Windows case-sensitive directories with folded names must
        // resolve to the very same native directory object, not just spelling.
        if (!requested.isDirectory() || [requested.dev, requested.ino].join(':') !== sourceVersion ||
            !matchesLibraryPath(directory, canonical) || libraryPathVersion(canonical, 'directory') !== sourceVersion ||
            this.resolveStorageDirectory(canonical) !== storage ||
            libraryPathVersion(root, 'directory') !== rootVersion || libraryPathVersion(catalogPath, 'file') !== catalogVersion)
          throw new ArsenalResultLocationUnavailable();
      } catch { throw new ArsenalResultLocationUnavailable(); }
    };
    const opened = await this.root(canonical).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (opened && opened !== root) throw new ArsenalResultLocationUnavailable();
    const query = filters.search?.normalize('NFKC').trim().toLowerCase();
    const entries = opened ? (await this.read(opened)).entries.filter(entry =>
      (filters.includeRetired || !entry.retired) &&
      (!query || [entry.name, entry.category, ...entry.tags].some(value => value.normalize('NFKC').toLowerCase().includes(query))) &&
      (!filters.category || entry.category === filters.category) && (!filters.favoriteOnly || entry.favorite) &&
      (!filters.tag || entry.tags.includes(filters.tag))) : [];
    assertCurrent();
    return { entries, assertCurrent };
  }

  async list(directory: string, filters: LibraryFilters = {}) {
    const read = await this.readList(directory, filters);
    read.assertCurrent();
    return read.entries;
  }

  /** The selected library pointer and its current catalog share one read
   * witness. The caller can revalidate synchronously after its own awaits. */
  async readKnownEntries(filters: LibraryFilters = {}): Promise<LibraryRead> {
    const preferences = await this.preferencesDirectory('resource-library-location-v1', false).catch(() => null);
    if (!preferences) return { entries: [], assertCurrent() {} };
    const file = this.fileSystem.projectFilePath(preferences);
    const pointer = libraryPathVersion(file, 'file');
    const directory = await this.knownDirectory();
    if (!directory) return { entries: [], assertCurrent() {} };
    const read = await this.readList(directory, filters);
    const assertCurrent = () => {
      if (libraryPathVersion(file, 'file') !== pointer) throw new ArsenalResultLocationUnavailable();
      read.assertCurrent();
    };
    assertCurrent();
    return { entries: read.entries, assertCurrent };
  }

  async editEntry(directory: string, entryId: string,
    patch: Partial<Pick<Entry, 'name' | 'category' | 'tags' | 'favorite' | 'retired'>>) {
    const root = await this.root(directory);
    return this.operations.runExclusive(root, async () => {
      const catalog = await this.read(root);
      const previous = catalog.entries.find(entry => entry.id === entryId);
      if (!previous) throw new Error('资源库条目已不存在。');
      const updated = EntrySchema.parse({ ...previous, ...patch });
      await this.write(root, catalog.entries.map(entry => entry === previous ? updated : entry));
      return updated;
    });
  }

  private async inspectPurge(entry: Entry, versionId: string, isInUse = () => false): Promise<PurgePlan> {
    if (!entry.versions.some(version => version.id === versionId)) throw new Error('找不到指定的资源版本。');
    const projects = await this.knownProjectRoots(entry.id);
    const references: PurgePlan['references'] = [];
    let unavailableProjectCount = 0;
    for (const root of projects ?? []) {
      try {
        if (await realpath(root) !== root) throw new Error('工程位置已变更。');
        const info = await lstat(this.fileSystem.projectFilePath(root));
        if (!info.isFile() || info.isSymbolicLink()) throw new Error('工程文件不可用。');
        const { project } = await this.projectService.openReadOnly(root);
        for (const link of project.libraryInstallations ?? []) if (link.entryId === entry.id && link.versionId === versionId && link.mode !== 'independent') {
          const definition = nativeLibraryDefinitions(project, link.kind, link.actorId).find(item => item.id === link.targetId);
          if (definition) references.push({ projectName: project.name, characterName: definition.name, mode: link.mode });
        }
        for (const character of project.characters) {
          const link = character.importProvenance?.library;
          if (link && link.entryId === entry.id && link.mode !== 'independent' &&
            (link.versionId === versionId || Object.values(link.pendingSlots ?? {}).includes(versionId))) {
            references.push({ projectName: project.name, characterName: character.name, mode: link.mode });
          }
        }
      } catch { unavailableProjectCount++; }
    }
    const activeSelection = isInUse();
    return { entryId: entry.id, versionId, retired: !!entry.retired, activeSelection,
      knownProjectCount: projects?.length ?? 0, registryAvailable: projects !== null,
      unavailableProjectCount, references,
      canPurge: !!entry.retired && projects !== null && !references.length && !unavailableProjectCount && !activeSelection };
  }

  async planPurge(directory: string, entryId: string, versionId: string, isInUse?: () => boolean) {
    const root = await this.root(directory);
    const entry = (await this.read(root)).entries.find(candidate => candidate.id === entryId);
    if (!entry) throw new Error('资源库条目已不存在。');
    return this.inspectPurge(entry, versionId, isInUse);
  }

  async purgeVersion(directory: string, entryId: string, versionId: string, isInUse?: () => boolean) {
    const root = await this.root(directory);
    return this.operations.runExclusive(root, async () => {
      const catalog = await this.read(root);
      const { projectRoot, entry } = await this.resolveVersion(directory, entryId, versionId);
      const plan = await this.inspectPurge(entry, versionId, isInUse);
      if (!plan.canPurge) throw new Error('条目仍在使用、工程无法核对或尚未退役，未永久清理。');
      const versions = entry.versions.filter(version => version.id !== versionId);
      const updated = versions.length ? { ...entry, versions } : null;
      const staging = path.join(path.dirname(projectRoot), `.purging-${randomUUID()}`);
      await rename(projectRoot, staging);
      try {
        await this.write(root, catalog.entries.flatMap(item => item.id === entry.id ? updated ? [updated] : [] : [item]));
      } catch (error) {
        await rename(staging, projectRoot);
        throw error;
      }
      let residual = false;
      try { await this.fileSystem.removeNewProjectRoot(staging); } catch { residual = true; }
      return { entryId, entry: updated, residual };
    });
  }

  /** The existing import service accepts this validated package as a source Project. */
  async resolveVersion(directory: string, entryId: string, versionId?: string) {
    const root = await this.root(directory);
    const entry = (await this.read(root)).entries.find(candidate => candidate.id === entryId);
    const version = versionId ? entry?.versions.find(item => item.id === versionId) : defaultLibraryVersion(entry);
    if (!version || !entry) throw new Error('找不到指定的资源版本。');
    const packages = path.join(root, PACKAGES_DIRECTORY);
    await assertRealDirectory(packages, root, false);
    const projectRoot = path.join(packages, `${version.id}.pandastage`);
    await assertRealDirectory(projectRoot, packages, false);
    const projectFile = await lstat(this.fileSystem.projectFilePath(projectRoot));
    if (!projectFile.isFile() || projectFile.isSymbolicLink()) throw new Error('不能打开被重定向的资源版本。');
    await this.assertLocalResult(root, this.fileSystem.projectFilePath(projectRoot));
    const snapshot = (await this.projectService.openReadOnly(projectRoot)).project;
    if (snapshot.id !== version.id ||
      !buildProjectResourceImportCatalog(snapshot, snapshot, ['character-action', 'character-pose', 'character-skin'].includes(entry.kind), entry.kind === 'whole-shot')
        .some(row => row.kind === entry.kind && row.id === entry.definitionId && row.supported))
      throw new Error('资源版本内容与目录不匹配。');
    if (this.movedResultRoots.has(root)) {
      // Check only the selected package's exact dependencies before native
      // review/hash/import can read bytes. Never hydrate unrelated versions.
      const assetsRoot = path.join(projectRoot, 'assets');
      for (const asset of snapshot.assets) {
        const file = path.resolve(projectRoot, asset.relativePath);
        if (file === assetsRoot || !isWithin(assetsRoot, file) || asset.relativePath.includes(':'))
          throw Error('资源包包含非法素材路径。');
        await this.assertLocalResult(root, file);
      }
    }
    if (version.review) {
      if (!version.reviewedDigest || reviewedLibraryProjectDigest(snapshot) !== version.reviewedDigest ||
          snapshot.assets.some(asset => !asset.sha256)) throw new Error('待认可角色包的结构已变化，未沿用旧决定。');
      await sealReviewedLibraryMedia(projectRoot, snapshot);
    }
    return { projectRoot, characterId: entry.definitionId, entry, version, ...(version.review && { reviewedProject: snapshot }) };
  }
}
