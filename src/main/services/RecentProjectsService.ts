import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { hydrateProjectFile } from './project-structure-files';
import { migrateProject } from '../../domain';
import {
  ProjectDocumentSchema,
  type ProjectDocument,
} from '../../shared/project-api';
import {
  RecentProjectEntrySchema,
  type RecentProjectEntry,
  type RecentProjectsErrorCode,
} from '../../shared/recent-projects-api';
import { PathService } from './PathService';

const RECENT_PROJECTS_SCHEMA_VERSION = 1 as const;
const MAX_RECENT_PROJECTS = 12;
/** Classic racy-clean window: only trust stat-cached status for files whose
 * mtime is safely in the past so same-tick overwrites always re-verify. */
const STATUS_CACHE_RACY_CLEAN_NS = 2_000_000_000n;
const STATUS_CACHE_MAX_ENTRIES = 64;

const StoredRecentProjectSchema = RecentProjectEntrySchema.omit({
  status: true,
}).extend({ upgrade: z.strictObject({ root: z.string(), version: z.hash('sha256') }).optional() });

const RecentProjectsConfigSchema = z
  .object({
    schemaVersion: z.literal(RECENT_PROJECTS_SCHEMA_VERSION),
    entries: z.array(StoredRecentProjectSchema).max(MAX_RECENT_PROJECTS),
  })
  .strict();

type StoredRecentProject = z.infer<typeof StoredRecentProjectSchema>;
type RecentProjectsConfig = z.infer<typeof RecentProjectsConfigSchema>;

export interface RecentProjectsServiceOptions {
  configurationFilePath: string;
  pathService?: PathService;
  now?: () => Date;
}

export class RecentProjectsServiceError extends Error {
  constructor(
    readonly code: RecentProjectsErrorCode,
    readonly projectRoot: string | null,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'RecentProjectsServiceError';
  }
}

export class RecentProjectsService {
  private readonly configurationFilePath: string;
  private readonly pathService: PathService;
  private readonly now: () => Date;
  private readonly statusCache = new Map<
    string,
    { fingerprint: string; projectId: string | null }
  >();

  constructor(options: RecentProjectsServiceOptions) {
    this.configurationFilePath = path.resolve(
      options.configurationFilePath,
    );
    this.pathService = options.pathService ?? new PathService();
    this.now = options.now ?? (() => new Date());
  }

  configPath(): string {
    return this.configurationFilePath;
  }

  async list(scope?: 'known' | { projectId: string; projectRoot: string }): Promise<RecentProjectEntry[]> {
    const config = await this.readConfig();
    const visible = ({ projectRoot, projectId, projectName, lastOpenedAt }: StoredRecentProject) =>
      ({ projectRoot, projectId, projectName, lastOpenedAt });
    if (scope === 'known') return config.entries.map(entry => ({ ...visible(entry), status: 'checking' }));
    const entries = scope ? config.entries.filter(entry =>
      entry.projectRoot === scope.projectRoot && entry.projectId === scope.projectId) : config.entries;
    return Promise.all(
      entries.map(async (entry) => ({
        ...visible(entry),
        status: await this.inspectStatus(entry),
      })),
    );
  }

  async record(rawDocument: ProjectDocument): Promise<RecentProjectEntry[]> {
    const document = ProjectDocumentSchema.parse(rawDocument);
    await this.persistEntry(
      document.projectRoot,
      document.project.id,
      document.project.name,
    );
    return this.list();
  }

  /** Fast path for Main callers that already hold a validated ProjectDocument
   * and do not consume the refreshed recent-project status list. */
  async recordEntry(
    document: Pick<ProjectDocument, 'projectRoot'> & {
      project: Pick<ProjectDocument['project'], 'id' | 'name'>;
    },
  ): Promise<void> {
    await this.persistEntry(
      document.projectRoot,
      document.project.id,
      document.project.name,
    );
  }

  async recordUpgrade(document: ProjectDocument, source: string, version: string): Promise<void> {
    await this.persistEntry(document.projectRoot, document.project.id, document.project.name,
      { root: await realpath(source), version });
  }

  async continuation(document: ProjectDocument): Promise<string | undefined> {
    if (!document.upgradeSourceVersion) return;
    const { entries } = await this.readConfig();
    const physical = await realpath(document.projectRoot);
    for (const entry of entries) {
      if (entry.projectId !== document.project.id ||
          entry.upgrade?.version !== document.upgradeSourceVersion) continue;
      const source = await realpath(entry.upgrade.root).catch(() => undefined);
      if (source && this.pathService.same(source, physical)) return entry.projectRoot;
    }
  }

  private async persistEntry(
    rawProjectRoot: string,
    projectId: string,
    projectName: string,
    upgrade?: StoredRecentProject['upgrade'],
  ): Promise<void> {
    const config = await this.readConfig();
    const projectRoot = this.pathService.resolve(rawProjectRoot);
    const key = this.pathService.comparisonKey(projectRoot);
    const conflict = config.entries.find(
      (candidate) =>
        this.pathService.comparisonKey(candidate.projectRoot) === key &&
        candidate.projectId !== projectId,
    );
    if (conflict) {
      throw new RecentProjectsServiceError(
        'RECENT_PROJECT_MISMATCH',
        projectRoot,
        `The path is already recorded for ${conflict.projectName}; resolve that identity conflict explicitly.`,
      );
    }
    const prior = config.entries.find(entry => this.pathService.same(entry.projectRoot, projectRoot));
    const entry: StoredRecentProject = StoredRecentProjectSchema.parse({
      upgrade: upgrade ?? prior?.upgrade,
      projectId,
      projectName,
      projectRoot,
      lastOpenedAt: this.now().toISOString(),
    });
    const upgradedSources = new Set<StoredRecentProject>();
    if (upgrade) for (const candidate of config.entries) {
      if (candidate.projectId !== projectId) continue;
      const physical = await realpath(candidate.projectRoot).catch(() => candidate.projectRoot);
      if (this.pathService.same(physical, upgrade.root)) upgradedSources.add(candidate);
    }
    const entries = [
      entry,
      ...config.entries.filter(
        (candidate) =>
          this.pathService.comparisonKey(candidate.projectRoot) !== key &&
          !upgradedSources.has(candidate),
      ),
    ].slice(0, MAX_RECENT_PROJECTS);
    await this.writeConfig({ schemaVersion: 1, entries });
  }

  async remove(rawProjectRoot: string): Promise<RecentProjectEntry[]> {
    const projectRoot = this.pathService.resolve(rawProjectRoot);
    const key = this.pathService.comparisonKey(projectRoot);
    const config = await this.readConfig();
    const entries = config.entries.filter(
      (entry) =>
        this.pathService.comparisonKey(entry.projectRoot) !== key,
    );
    await this.writeConfig({ schemaVersion: 1, entries });
    return this.list();
  }

  async relocate(
    rawPreviousRoot: string,
    rawDocument: ProjectDocument,
  ): Promise<RecentProjectEntry[]> {
    const previousRoot = this.pathService.resolve(rawPreviousRoot);
    const previousKey = this.pathService.comparisonKey(previousRoot);
    const document = ProjectDocumentSchema.parse(rawDocument);
    const config = await this.readConfig();
    const previous = config.entries.find(
      (entry) =>
        this.pathService.comparisonKey(entry.projectRoot) === previousKey,
    );
    if (!previous) {
      throw new RecentProjectsServiceError(
        'RECENT_PROJECT_NOT_FOUND',
        previousRoot,
        `Recent project was not found: ${previousRoot}`,
      );
    }
    if (previous.projectId !== document.project.id) {
      throw new RecentProjectsServiceError(
        'RECENT_PROJECT_MISMATCH',
        previousRoot,
        `The selected directory contains another project and cannot replace ${previous.projectName}.`,
      );
    }

    const nextRoot = this.pathService.resolve(document.projectRoot);
    const nextKey = this.pathService.comparisonKey(nextRoot);
    const relocated: StoredRecentProject = {
      projectId: document.project.id,
      projectName: document.project.name,
      projectRoot: nextRoot,
      lastOpenedAt: this.now().toISOString(),
    };
    const entries = [
      relocated,
      ...config.entries.filter((entry) => {
        const key = this.pathService.comparisonKey(entry.projectRoot);
        return key !== previousKey && key !== nextKey;
      }),
    ].slice(0, MAX_RECENT_PROJECTS);
    await this.writeConfig({ schemaVersion: 1, entries });
    return this.list();
  }

  private async inspectStatus(
    entry: StoredRecentProject,
  ): Promise<RecentProjectEntry['status']> {
    const projectFilePath = this.pathService.join(
      entry.projectRoot,
      'project.json',
    );
    const cacheKey = this.pathService.comparisonKey(projectFilePath);
    let fingerprint: string | null = null;
    let racyClean = false;
    try {
      const fileStat = await stat(projectFilePath, { bigint: true });
      if (!fileStat.isFile()) {
        this.statusCache.delete(cacheKey);
        return 'invalid';
      }
      if (fileStat.ino !== 0n) {
        fingerprint = `${fileStat.dev}:${fileStat.ino}:${fileStat.size}:${fileStat.mtimeNs}:${fileStat.ctimeNs}`;
        const nowNs = BigInt(Date.now()) * 1_000_000n;
        racyClean = nowNs - fileStat.mtimeNs >= STATUS_CACHE_RACY_CLEAN_NS;
        if (racyClean) {
          const cached = this.statusCache.get(cacheKey);
          if (cached && cached.fingerprint === fingerprint) {
            if (cached.projectId === null) return 'invalid';
            return cached.projectId === entry.projectId
              ? 'available'
              : 'mismatched';
          }
        }
      }
    } catch (error) {
      this.statusCache.delete(cacheKey);
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR'
        ? 'missing'
        : 'invalid';
    }

    try {
      const serialized = await readFile(projectFilePath, 'utf8');
      const project = migrateProject(await hydrateProjectFile(entry.projectRoot, JSON.parse(serialized)));
      if (fingerprint && racyClean) {
        this.recordStatusCache(cacheKey, fingerprint, project.id);
      } else {
        this.statusCache.delete(cacheKey);
      }
      return project.id === entry.projectId
        ? 'available'
        : 'mismatched';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        this.statusCache.delete(cacheKey);
        return 'missing';
      }
      if (fingerprint && racyClean) {
        this.recordStatusCache(cacheKey, fingerprint, null);
      } else {
        this.statusCache.delete(cacheKey);
      }
      return 'invalid';
    }
  }

  private recordStatusCache(
    cacheKey: string,
    fingerprint: string,
    projectId: string | null,
  ): void {
    this.statusCache.delete(cacheKey);
    this.statusCache.set(cacheKey, { fingerprint, projectId });
    while (this.statusCache.size > STATUS_CACHE_MAX_ENTRIES) {
      const oldest = this.statusCache.keys().next().value;
      if (oldest === undefined) break;
      this.statusCache.delete(oldest);
    }
  }

  private async readConfig(): Promise<RecentProjectsConfig> {
    let serialized: string;
    try {
      serialized = await readFile(this.configurationFilePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { schemaVersion: 1, entries: [] };
      }
      throw this.configError('RECENT_PROJECT_CONFIG_FAILED', error);
    }

    try {
      return RecentProjectsConfigSchema.parse(JSON.parse(serialized));
    } catch (error) {
      throw this.configError('RECENT_PROJECT_CONFIG_INVALID', error);
    }
  }

  private async writeConfig(config: RecentProjectsConfig): Promise<void> {
    const parsed = RecentProjectsConfigSchema.parse(config);
    const directory = path.dirname(this.configurationFilePath);
    const temporaryPath = path.join(
      directory,
      `.recent-projects.${randomUUID()}.tmp`,
    );
    try {
      await mkdir(directory, { recursive: true });
      await writeFile(
        temporaryPath,
        `${JSON.stringify(parsed, null, 2)}\n`,
        { encoding: 'utf8', flag: 'wx', mode: 0o600 },
      );
      await rename(temporaryPath, this.configurationFilePath);
    } catch (error) {
      throw this.configError('RECENT_PROJECT_CONFIG_FAILED', error);
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }

  private configError(
    code:
      | 'RECENT_PROJECT_CONFIG_INVALID'
      | 'RECENT_PROJECT_CONFIG_FAILED',
    error: unknown,
  ): RecentProjectsServiceError {
    return new RecentProjectsServiceError(
      code,
      null,
      `Recent projects configuration could not be ${code === 'RECENT_PROJECT_CONFIG_INVALID' ? 'read' : 'saved'}.`,
      { cause: error },
    );
  }
}
