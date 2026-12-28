import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ProjectSchema, type Project } from '../../domain';
import {
  FlaCharacterCreateErrorCodeSchema,
  FlaCharacterCreateResultIdentitySchema,
  FlaCharacterCreateResultSchema,
  type FlaCharacterCreateErrorCode,
  type FlaCharacterCreateResult,
} from '../../shared/fla-character-create-api';
import { FLA_PART_PREVIEW_LIMITS } from '../../shared/fla-part-preview-api';
import { readBoundedJsonFile, writeDurableJsonFile } from './fla-commit-primitives';
import { HashService } from './HashService';

const FILE_PREFIX = '.fla-character-create.';
const FILE_SUFFIX = '.json';
const TEMP_PREFIX = '.fla-character-create-journal.';
const MAX_JOURNAL_BYTES = 8 * 1024 * 1024;

const JournalFileSchema = z.object({
  assetId: z.string().trim().min(1).max(200),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  temporaryFileName: z.string().regex(/^\.fla-character-create\.[a-f0-9-]{36}\.\d+\.tmp$/u),
  targetFileName: z.string().regex(/^[^\\/]+\.png$/u).max(260),
}).strict();

const ResultIdentitySchema = FlaCharacterCreateResultIdentitySchema;

const JournalSchema = z.object({
  version: z.literal(1),
  operationId: z.uuid(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  projectId: z.string().trim().min(1).max(200),
  baseRevision: z.number().int().nonnegative(),
  savedRevision: z.number().int().nonnegative(),
  projectSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  phase: z.enum(['planned', 'staged', 'finalized', 'saving', 'committed']),
  result: ResultIdentitySchema,
  files: z.array(JournalFileSchema).max(FLA_PART_PREVIEW_LIMITS.maxParts),
}).strict().superRefine((journal, context) => {
  if (journal.savedRevision !== journal.baseRevision + 1) {
    context.addIssue({ code: 'custom', path: ['savedRevision'], message: 'Character creation journal must describe one Project revision.' });
  }
  if (journal.result.operationId !== journal.operationId ||
      journal.result.projectId !== journal.projectId ||
      journal.result.baseRevision !== journal.baseRevision ||
      journal.result.savedRevision !== journal.savedRevision) {
    context.addIssue({ code: 'custom', path: ['result'], message: 'Journal result identity does not match the operation.' });
  }
});

const FailureReceiptSchema = z.object({
  version: z.literal(1),
  operationId: z.uuid(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  projectId: z.string().trim().min(1).max(200),
  baseRevision: z.number().int().nonnegative(),
  openInstanceId: z.number().int().positive(),
  error: z.object({
    code: FlaCharacterCreateErrorCodeSchema,
    message: z.string().trim().min(1).max(1_000),
  }).strict(),
}).strict();

export type FlaCharacterCreateJournal = z.infer<typeof JournalSchema>;
export type FlaCharacterCreateFailureReceipt = z.infer<typeof FailureReceiptSchema>;

export interface FlaCharacterCreateJournalFaultInjector {
  beforeWrite?(journal: FlaCharacterCreateJournal): void | Promise<void>;
  afterSync?(journal: FlaCharacterCreateJournal): void | Promise<void>;
  beforeClear?(operationId: string): void | Promise<void>;
}

export class FlaCharacterCreateJournalService {
  constructor(
    private readonly faults: FlaCharacterCreateJournalFaultInjector = {},
    private readonly hashService = new HashService(),
  ) {}

  directory(projectRoot: string): string {
    return path.join(projectRoot, 'recovery');
  }

  filePath(projectRoot: string, operationId: string): string {
    if (!z.uuid().safeParse(operationId).success) {
      throw new Error('Invalid FLA character creation operation ID.');
    }
    return path.join(this.directory(projectRoot), `${FILE_PREFIX}${operationId}${FILE_SUFFIX}`);
  }

  failureFilePath(projectRoot: string, operationId: string): string {
    if (!z.uuid().safeParse(operationId).success) {
      throw new Error('Invalid FLA character creation operation ID.');
    }
    return path.join(this.directory(projectRoot), `${FILE_PREFIX}${operationId}.failed.json`);
  }

  async write(projectRoot: string, rawJournal: FlaCharacterCreateJournal): Promise<void> {
    const journal = JournalSchema.parse(rawJournal);
    await writeDurableJsonFile(journal, {
      targetPath: this.filePath(projectRoot, journal.operationId),
      temporaryPath: path.join(this.directory(projectRoot), `${TEMP_PREFIX}${journal.operationId}.tmp`),
      maxBytes: MAX_JOURNAL_BYTES,
      label: 'FLA character creation journal',
      flag: 'w',
      beforeWrite: (entry) => this.faults.beforeWrite?.(entry),
      afterSync: (entry) => this.faults.afterSync?.(entry),
    });
  }

  async read(projectRoot: string, operationId: string): Promise<FlaCharacterCreateJournal | null> {
    return readBoundedJsonFile(
      this.filePath(projectRoot, operationId),
      MAX_JOURNAL_BYTES,
      JournalSchema,
      'FLA character creation journal',
    );
  }

  async writeFailure(
    projectRoot: string,
    rawReceipt: {
      version: 1;
      operationId: string;
      fingerprint: string;
      projectId: string;
      baseRevision: number;
      openInstanceId: number;
      error: { code: FlaCharacterCreateErrorCode; message: string };
    },
  ): Promise<void> {
    const receipt = FailureReceiptSchema.parse(rawReceipt);
    await writeDurableJsonFile(receipt, {
      targetPath: this.failureFilePath(projectRoot, receipt.operationId),
      temporaryPath: path.join(this.directory(projectRoot), `.fla-character-create-failure.${receipt.operationId}.tmp`),
      maxBytes: MAX_JOURNAL_BYTES,
      label: 'FLA character creation failure receipt',
      flag: 'wx',
    });
  }

  async readFailure(projectRoot: string, operationId: string): Promise<FlaCharacterCreateFailureReceipt | null> {
    return readBoundedJsonFile(
      this.failureFilePath(projectRoot, operationId),
      MAX_JOURNAL_BYTES,
      FailureReceiptSchema,
      'FLA character creation failure receipt',
    );
  }

  async list(projectRoot: string): Promise<FlaCharacterCreateJournal[]> {
    let names: string[];
    try {
      names = await readdir(this.directory(projectRoot));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const journals: FlaCharacterCreateJournal[] = [];
    for (const name of names) {
      const match = /^\.fla-character-create\.([a-f0-9-]{36})\.json$/u.exec(name);
      if (!match?.[1]) continue;
      const journal = await this.read(projectRoot, match[1]);
      if (journal) journals.push(journal);
    }
    return journals;
  }

  async clear(projectRoot: string, operationId: string): Promise<void> {
    await this.faults.beforeClear?.(operationId);
    await rm(this.filePath(projectRoot, operationId), { force: true });
  }

  projectSha256(project: Project): string {
    return this.hashService.hashBytes(Buffer.from(JSON.stringify(ProjectSchema.parse(project)), 'utf8')).hex;
  }

  matchesCommittedProject(journal: FlaCharacterCreateJournal, project: Project): boolean {
    return this.projectSha256(project) === journal.projectSha256;
  }

  resultForProject(
    journal: FlaCharacterCreateJournal,
    project: Project,
  ): FlaCharacterCreateResult {
    return FlaCharacterCreateResultSchema.parse({
      ...journal.result,
      project: ProjectSchema.parse(project),
    });
  }
}
