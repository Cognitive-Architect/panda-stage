import type { Project } from '../../domain/models/project';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ResourceLibraryEntrySchema as EntrySchema, ResourceLibraryVersionSchema as VersionSchema } from '../../shared/resource-library-api';
import { packResourceLibraryCharacter } from '../../domain/services/ResourceLibraryCharacterPackage';
import { ProjectFileNotFoundError, ProjectFileSystemService } from './ProjectFileSystemService';
import { ProjectOperationCoordinator } from './ProjectOperationCoordinator';
import type { ProjectService } from './ProjectService';

const CatalogSchema = z.strictObject({ format: z.literal('panda-resource-library-v1'), entries: z.array(EntrySchema) })
  .refine(catalog => new Set(catalog.entries.map(entry => entry.id)).size === catalog.entries.length &&
    new Set(catalog.entries.flatMap(entry => entry.versions.map(version => version.id))).size ===
    catalog.entries.reduce((sum, entry) => sum + entry.versions.length, 0));
type Entry = z.infer<typeof EntrySchema>;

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

  constructor(private readonly projectService: ProjectService,
    private readonly fileSystem: ProjectFileSystemService = new ProjectFileSystemService(),
    private readonly createId: () => string = randomUUID,
    private readonly now: () => Date = () => new Date()) {}

  private async root(parent: string, create = false) {
    const canonical = await realpath(parent);
    const root = path.join(canonical, LOCK_DIRECTORY);
    await assertRealDirectory(root, canonical, create);
    return root;
  }

  private async read(root: string): Promise<z.infer<typeof CatalogSchema>> {
    try {
      const info = await lstat(this.fileSystem.projectFilePath(root));
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('不能打开被重定向的资源库索引。');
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

  async publishCharacter(input: { libraryDirectory: string; sourceProjectRoot: string; characterId: string;
    entryId?: string; category?: string; tags?: readonly string[]; expectedProject?: Project }) {
    const sourceRoot = await realpath(input.sourceProjectRoot);
    const parent = await realpath(input.libraryDirectory);
    if (isWithin(sourceRoot, parent)) throw new Error('资源库不能放在正在发布的项目目录内。');
    const root = await this.root(parent, true);
    return this.operations.runExclusive(root, () => this.projectService.withSavedSnapshot(sourceRoot, async document => {
      const project = document.project;
      if (input.expectedProject && JSON.stringify(project) !== JSON.stringify({ ...input.expectedProject, updatedAt: project.updatedAt })) {
        throw new Error('请先保存当前工程，再发布角色。');
      }
      const catalog = await this.read(root);
      const requested = input.entryId ? catalog.entries.find(entry => entry.id === input.entryId) :
        catalog.entries.find(entry => entry.sourceProjectId === project.id && entry.definitionId === input.characterId);
      if ((input.entryId && !requested) || (requested &&
        (requested.sourceProjectId !== project.id || requested.definitionId !== input.characterId))) {
        throw new Error('所选版本条目不属于当前项目中的角色。');
      }
      const version = VersionSchema.parse({ id: this.createId(), publishedAt: this.now().toISOString() });
      const snapshot = packResourceLibraryCharacter(project, input.characterId, version.id, version.publishedAt);
      const entry = EntrySchema.parse({ id: requested?.id ?? this.createId(), kind: 'character',
        name: requested?.name ?? snapshot.name, category: input.category ?? requested?.category ?? '角色',
        tags: input.tags ?? requested?.tags ?? [], favorite: requested?.favorite ?? false,
        sourceProjectId: project.id, definitionId: input.characterId, versions: [...requested?.versions ?? [], version],
      });
      const packages = path.join(root, PACKAGES_DIRECTORY);
      await assertRealDirectory(packages, root, true);
      const versionRoot = path.join(packages, `${version.id}.pandastage`);
      await this.fileSystem.createProjectTree(versionRoot);
      try {
        await this.fileSystem.copyProjectAssets(sourceRoot, versionRoot, snapshot.assets.map(asset => asset.relativePath), true);
        await this.fileSystem.writeProjectFileAtomically(versionRoot, JSON.stringify(snapshot));
        await this.write(root, [...catalog.entries.filter(row => row.id !== entry.id), entry]);
      } catch (error) {
        await this.fileSystem.removeNewProjectRoot(versionRoot).catch(() => undefined);
        throw error;
      }
      return { entry, version };
    }));
  }

  async list(directory: string, filters: { search?: string; category?: string; tag?: string; favoriteOnly?: boolean } = {}) {
    const canonical = await realpath(directory);
    const root = await this.root(canonical).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (!root) return [];
    const query = filters.search?.normalize('NFKC').trim().toLowerCase();
    return (await this.read(root)).entries.filter(entry =>
      (!query || [entry.name, entry.category, ...entry.tags].some(value => value.normalize('NFKC').toLowerCase().includes(query))) &&
      (!filters.category || entry.category === filters.category) &&
      (!filters.tag || entry.tags.includes(filters.tag)) && (!filters.favoriteOnly || entry.favorite));
  }

  async editEntry(directory: string, entryId: string,
    patch: Partial<Pick<Entry, 'name' | 'category' | 'tags' | 'favorite'>>) {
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

  /** The existing import service accepts this validated package as a source Project. */
  async resolveVersion(directory: string, entryId: string, versionId?: string) {
    const root = await this.root(directory);
    const entry = (await this.read(root)).entries.find(candidate => candidate.id === entryId);
    const version = versionId ? entry?.versions.find(item => item.id === versionId) : entry?.versions.at(-1);
    if (!version || !entry) throw new Error('找不到指定的资源版本。');
    const packages = path.join(root, PACKAGES_DIRECTORY);
    await assertRealDirectory(packages, root, false);
    const projectRoot = path.join(packages, `${version.id}.pandastage`);
    await assertRealDirectory(projectRoot, packages, false);
    const projectFile = await lstat(this.fileSystem.projectFilePath(projectRoot));
    if (!projectFile.isFile() || projectFile.isSymbolicLink()) throw new Error('不能打开被重定向的资源版本。');
    const snapshot = (await this.projectService.openReadOnly(projectRoot)).project;
    if (snapshot.id !== version.id || !snapshot.characters.some(row => row.id === entry.definitionId))
      throw new Error('资源版本内容与目录不匹配。');
    return { projectRoot, characterId: entry.definitionId, entry, version };
  }
}
