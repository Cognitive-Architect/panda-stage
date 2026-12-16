import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ZodError } from 'zod';
import {
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  UnsupportedSchemaVersionError,
  detectSchemaVersion,
  type Project,
} from '../../domain';
import { upgradeV48ShotMotion } from '../../domain/migrations/shot-motion-v48';
import {
  RECOVERY_SCHEMA_VERSION,
  RecoveryCandidateHeaderSchema,
  RecoveryEnvelopeHeaderSchema,
  RecoveryEnvelopeSchema,
  type RecoveryCandidate,
  type RecoveryErrorCode,
} from '../../shared/recovery-api';
import {
  RecoveryFileSystemService, recoveryCheckpointDigest, recoveryCheckpointPath,
} from './RecoveryFileSystemService';
import {
  RECOVERY_SHOT_DELTA_VERSION, RecoveryDeltaCheckpointSchema, RecoveryShotDeltaSchema,
  encodeRecoveryShotDelta, materializeRecoveryShotDelta,
  type RecoveryCheckpoint, type RecoveryHeader,
} from './recovery-shot-delta';
import { RecoverySnapshotEncoder } from './recovery-snapshot-encoder';

const RECOVERY_FILE_PATTERN =
  /^(?<projectId>[0-9a-f-]{36})\.(?<savedAtMs>\d+)\.recovery\.json$/iu;

export interface RecoveryServiceOptions {
  fileSystem?: RecoveryFileSystemService;
  nowMs?: () => number;
}

export interface RecoveryRetentionOptions {
  /** When provided, only remove recovery files whose basenames are in this set. */
  onlyFileNames?: ReadonlySet<string>;
  preserveFileNames?: ReadonlySet<string>;
}

export interface RecoveryDetectOptions {
  excludeFileNames?: ReadonlySet<string>;
  knownPendingFileNames?: ReadonlySet<string>;
}

export interface RecoveryAssertDiscardedOptions {
  onlyFileNames?: ReadonlySet<string>;
}

export interface SessionRecoveryCleanupFailure {
  fileName: string;
  message: string;
  cause?: unknown;
}

export interface SessionRecoveryWriteResult {
  candidate: RecoveryCandidate;
  checkpoint?: RecoveryCheckpoint;
  removedFileNames: string[];
  cleanupFailures: SessionRecoveryCleanupFailure[];
}

interface ParsedRecoveryCandidate {
  candidate: RecoveryCandidate;
  baseFormalModifiedAtMs: number | undefined;
}

export class RecoveryServiceError extends Error {
  readonly details: string | undefined;

  constructor(
    readonly code: RecoveryErrorCode,
    readonly projectRoot: string,
    message: string,
    options?: ErrorOptions & { details?: string },
  ) {
    super(message, options);
    this.name = 'RecoveryServiceError';
    this.details = options?.details;
  }
}

export class RecoveryService {
  private readonly fileSystem: RecoveryFileSystemService;
  private readonly nowMs: () => number;
  private readonly sessionEncoder = new RecoverySnapshotEncoder();

  constructor(options: RecoveryServiceOptions = {}) {
    this.fileSystem = options.fileSystem ?? new RecoveryFileSystemService();
    this.nowMs = options.nowMs ?? Date.now;
  }

  async writeRecovery(
    rawProjectRoot: string,
    rawProject: Project,
    options?: RecoveryRetentionOptions,
  ): Promise<RecoveryCandidate> {
    const projectRoot = path.resolve(rawProjectRoot);
    const project = ProjectSchema.parse(rawProject);
    const savedAtMs = Math.trunc(this.nowMs());
    const fileName = this.fileName(project.id, savedAtMs);

    try {
      const baseFormalModifiedAtMs =
        await this.fileSystem.projectModifiedAtMs(projectRoot);
      // The owned Project was parsed once before the first await. Headers
      // are validated separately; the on-disk/read contracts are unchanged.
      const header = RecoveryEnvelopeHeaderSchema.parse({
        schemaVersion: RECOVERY_SCHEMA_VERSION,
        projectId: project.id,
        savedAtMs,
        baseFormalModifiedAtMs,
      });
      const envelope = { ...header, project };
      const recoveryFilePath =
        await this.fileSystem.writeRecoveryAtomically(
          projectRoot,
          fileName,
          `${JSON.stringify(envelope, null, 2)}\n`,
        );
      await this.removeOlderRecoveries(
        projectRoot,
        project.id,
        fileName,
        options,
      );
      return { ...RecoveryCandidateHeaderSchema.parse({
        projectRoot,
        recoveryFilePath,
        projectId: project.id,
        savedAtMs,
      }), project };
    } catch (error) {
      throw this.mapError(
        'RECOVERY_WRITE_FAILED',
        projectRoot,
        'write recovery snapshot',
        error,
      );
    }
  }

  /** Internal writer for a validated immutable snapshot owned by Main's AutosaveService.
   * Raw callers must use writeRecovery; recovery reads still fully validate. */
  async writeSessionRecovery(
    rawProjectRoot: string,
    project: Project,
    ownedFileNames: ReadonlySet<string>,
    previousCheckpoint?: RecoveryCheckpoint,
  ): Promise<SessionRecoveryWriteResult> {
    const projectRoot = path.resolve(rawProjectRoot);
    const checkpointTime = previousCheckpoint
      ? Number(RECOVERY_FILE_PATTERN.exec(previousCheckpoint.candidateName)?.groups?.savedAtMs) : NaN;
    const savedAtMs = Math.max(Math.trunc(this.nowMs()), Number.isFinite(checkpointTime) ? checkpointTime + 1 : 0);
    const fileName = this.fileName(project.id, savedAtMs);

    let candidate: RecoveryCandidate;
    let checkpoint: RecoveryCheckpoint;
    try {
      const baseFormalModifiedAtMs =
        await this.fileSystem.projectModifiedAtMs(projectRoot);
      // Compatible whole snapshot or one independent, checkpointed delta.
      // Both keep the formal Project and existing recovery ownership intact.
      const header = RecoveryEnvelopeHeaderSchema.parse({
        schemaVersion: RECOVERY_SCHEMA_VERSION,
        projectId: project.id,
        savedAtMs,
        baseFormalModifiedAtMs,
      });
      const written = await this.publishSessionRecovery(
        projectRoot, fileName, header, project,
        previousCheckpoint && ownedFileNames.has(previousCheckpoint.candidateName) ? previousCheckpoint : undefined,
      );
      checkpoint = written.checkpoint;
      const recoveryFilePath = written.recoveryFilePath;
      candidate = { ...RecoveryCandidateHeaderSchema.parse({
        projectRoot,
        recoveryFilePath,
        projectId: project.id,
        savedAtMs,
      }), project };
    } catch (error) {
      throw this.mapError(
        'RECOVERY_WRITE_FAILED',
        projectRoot,
        'write recovery snapshot',
        error,
      );
    }

    const targets = [...ownedFileNames].filter(
      (name) =>
        name !== fileName &&
        RECOVERY_FILE_PATTERN.exec(name)?.groups?.projectId === project.id,
    );
    const removedFileNames: string[] = [];
    const cleanupFailures: SessionRecoveryCleanupFailure[] = [];
    const recoveryDir = this.fileSystem.recoveryDirectory(projectRoot);
    for (const targetName of targets) {
      try {
        await this.fileSystem.removeRecoveryCandidate(path.join(recoveryDir, targetName));
        removedFileNames.push(targetName);
      } catch (error) {
        cleanupFailures.push({
          fileName: targetName,
          message: error instanceof Error ? error.message : String(error),
          cause: error,
        });
      }
    }

    return {
      candidate,
      checkpoint,
      removedFileNames,
      cleanupFailures,
    };
  }

  private async publishSessionRecovery(
    projectRoot: string,
    fileName: string,
    header: RecoveryHeader,
    project: Project,
    previous?: RecoveryCheckpoint,
  ): Promise<{ recoveryFilePath: string; checkpoint: RecoveryCheckpoint }> {
    const target = path.join(this.fileSystem.recoveryDirectory(projectRoot), fileName);
    if (previous) {
      const nonce = randomUUID();
      const delta = encodeRecoveryShotDelta(header, previous, project, nonce);
      if (delta) {
        const prior = path.join(path.dirname(target), previous.candidateName);
        const source = previous.kind === 'linked' ? recoveryCheckpointPath(prior, previous.nonce) : prior;
        if (await this.fileSystem.linkRecoveryCheckpoint(projectRoot, source, target, nonce, previous.sha256)) {
          try {
            const recoveryFilePath = await this.fileSystem.writeRecoveryAtomically(projectRoot, fileName, delta, true);
            return { recoveryFilePath, checkpoint: { ...previous, candidateName: fileName, kind: 'linked', nonce } };
          } catch (error) {
            // This transaction owns only the companion until the atomic
            // manifest is committed. The prior candidate must stay usable.
            await this.fileSystem.removeFile(recoveryCheckpointPath(target, nonce)).catch(() => undefined);
            throw error;
          }
        }
      }
    }
    const serialized = this.sessionEncoder.encode(header, project);
    const recoveryFilePath = await this.fileSystem.writeRecoveryAtomically(projectRoot, fileName, serialized);
    return {
      recoveryFilePath,
      checkpoint: {
        candidateName: fileName, kind: 'full', project,
        byteLength: Buffer.byteLength(serialized), sha256: recoveryCheckpointDigest(serialized),
      },
    };
  }

  async detectLatest(
    rawProjectRoot: string,
    rawFormalProject: Project,
    options?: RecoveryDetectOptions,
  ): Promise<RecoveryCandidate | null> {
    const projectRoot = path.resolve(rawProjectRoot);
    const formalProject = ProjectSchema.parse(rawFormalProject);
    const excludeFileNames = options?.excludeFileNames;
    const knownPendingFileNames = options?.knownPendingFileNames;
    const parsedCreatedAt = Date.parse(formalProject.createdAt);
    const formalCreatedAtMs = Number.isFinite(parsedCreatedAt)
      ? Math.trunc(parsedCreatedAt)
      : null;
    try {
      const formalModifiedAtMs =
        await this.fileSystem.projectModifiedAtMs(projectRoot);
      const names = await this.fileSystem.listRecoveryFiles(projectRoot);
      let latestFresh: RecoveryCandidate | null = null;
      let latestStale: RecoveryCandidate | null = null;

      for (const name of names) {
        if (excludeFileNames?.has(name)) continue;
        const match = RECOVERY_FILE_PATTERN.exec(name);
        if (match?.groups?.projectId !== formalProject.id) continue;
        const filePath = path.join(
          this.fileSystem.recoveryDirectory(projectRoot),
          name,
        );
        const parsed = await this.tryReadCandidate(
          projectRoot,
          filePath,
          formalProject.id,
        );
        if (!parsed) continue;
        const { candidate, baseFormalModifiedAtMs } = parsed;
        if (candidate.savedAtMs > formalModifiedAtMs) {
          if (!latestFresh || candidate.savedAtMs > latestFresh.savedAtMs) {
            latestFresh = candidate;
          }
        } else {
          const isUnsettledNewEnvelope =
            baseFormalModifiedAtMs !== undefined &&
            candidate.savedAtMs > baseFormalModifiedAtMs;
          const isUnsettledLegacyEnvelope =
            baseFormalModifiedAtMs === undefined &&
            candidate.savedAtMs > 0 &&
            (formalCreatedAtMs === null ||
              candidate.savedAtMs >= formalCreatedAtMs - 1_000);
          if (
            isUnsettledNewEnvelope ||
            isUnsettledLegacyEnvelope ||
            knownPendingFileNames?.has(name)
          ) {
            if (!latestStale || candidate.savedAtMs > latestStale.savedAtMs) {
              latestStale = { ...candidate, staleAgainstFormal: true };
            }
          }
        }
      }
      return latestFresh ?? latestStale;
    } catch (error) {
      throw this.mapError(
        'RECOVERY_READ_FAILED',
        projectRoot,
        'detect recovery snapshots',
        error,
      );
    }
  }

  async restore(
    rawProjectRoot: string,
    rawRecoveryFilePath: string,
    expectedProjectId: string,
  ): Promise<RecoveryCandidate> {
    const projectRoot = path.resolve(rawProjectRoot);
    const recoveryFilePath = this.assertRecoveryPath(
      projectRoot,
      rawRecoveryFilePath,
    );
    try {
      const { candidate } = await this.readCandidate(
        projectRoot,
        recoveryFilePath,
        expectedProjectId,
      );
      if (candidate.projectId !== expectedProjectId) {
        throw new RecoveryServiceError(
          'RECOVERY_PROJECT_MISMATCH',
          projectRoot,
          `Cannot restore recovery at ${recoveryFilePath}: recovery project ID ${candidate.projectId} does not match current project ID ${expectedProjectId}.`,
          {
            details: `projectId=${candidate.projectId}, expected=${expectedProjectId} (${recoveryFilePath})`,
          },
        );
      }
      const formalModifiedAtMs =
        await this.fileSystem.projectModifiedAtMs(projectRoot);
      if (candidate.savedAtMs <= formalModifiedAtMs) {
        throw new RecoveryServiceError(
          'RECOVERY_STALE',
          projectRoot,
          `Recovery snapshot is older than the saved formal project: ${recoveryFilePath}`,
          {
            details: `savedAtMs=${candidate.savedAtMs}, formalModifiedAtMs=${formalModifiedAtMs} (${recoveryFilePath})`,
          },
        );
      }
      return candidate;
    } catch (error) {
      if (error instanceof RecoveryServiceError) throw error;
      throw this.mapError(
        'RECOVERY_INVALID',
        projectRoot,
        'restore recovery snapshot',
        error,
      );
    }
  }

  async ignore(
    rawProjectRoot: string,
    rawRecoveryFilePath: string,
    expectedProjectId: string,
  ): Promise<void> {
    const projectRoot = path.resolve(rawProjectRoot);
    const recoveryFilePath = this.assertRecoveryPath(
      projectRoot,
      rawRecoveryFilePath,
    );
    const match = RECOVERY_FILE_PATTERN.exec(path.basename(recoveryFilePath));
    const fileProjectId = match?.groups?.projectId;
    if (fileProjectId !== expectedProjectId) {
      throw new RecoveryServiceError(
        'RECOVERY_PROJECT_MISMATCH',
        projectRoot,
        `Cannot ignore recovery at ${recoveryFilePath}: recovery project ID ${fileProjectId ?? 'unknown'} does not match current project ID ${expectedProjectId}.`,
        {
          details: `fileProjectId=${fileProjectId ?? 'unknown'}, expected=${expectedProjectId} (${recoveryFilePath})`,
        },
      );
    }
  }

  async discardCandidate(
    rawProjectRoot: string,
    rawRecoveryFilePath: string,
    expectedProjectId: string,
  ): Promise<void> {
    const projectRoot = path.resolve(rawProjectRoot);
    const recoveryFilePath = this.assertRecoveryPath(
      projectRoot,
      rawRecoveryFilePath,
    );
    const fileName = path.basename(recoveryFilePath);
    const match = RECOVERY_FILE_PATTERN.exec(fileName);
    const fileProjectId = match?.groups?.projectId;
    if (fileProjectId !== expectedProjectId) {
      throw new RecoveryServiceError(
        'RECOVERY_PROJECT_MISMATCH',
        projectRoot,
        `Cannot discard recovery at ${recoveryFilePath}: recovery project ID ${fileProjectId ?? 'unknown'} does not match current project ID ${expectedProjectId}.`,
        {
          details: `fileProjectId=${fileProjectId ?? 'unknown'}, expected=${expectedProjectId} (${recoveryFilePath})`,
        },
      );
    }
    try {
      const companionName = await this.fileSystem.removeRecoveryCandidate(recoveryFilePath);
      const remaining = await this.fileSystem.listRecoveryFiles(projectRoot);
      if (remaining.includes(fileName) || (companionName && remaining.includes(companionName))) {
        throw new Error(`Recovery artifact remains: ${fileName}`);
      }
    } catch (error) {
      throw this.mapError(
        'RECOVERY_CLEANUP_FAILED',
        projectRoot,
        'discard recovery snapshot',
        error,
      );
    }
  }

  async cleanupAfterFormalSave(
    rawProjectRoot: string,
    projectId: string,
    options?: RecoveryRetentionOptions,
  ): Promise<void> {
    const projectRoot = path.resolve(rawProjectRoot);
    const preserveFileNames = options?.preserveFileNames;
    if (options?.onlyFileNames) {
      const targets = [...options.onlyFileNames].filter(
        (name) =>
          !preserveFileNames?.has(name) &&
          RECOVERY_FILE_PATTERN.exec(name)?.groups?.projectId === projectId,
      );
      await Promise.all(
        targets.map((name) =>
          this.fileSystem.removeRecoveryCandidate(
            path.join(this.fileSystem.recoveryDirectory(projectRoot), name),
          ),
        ),
      );
      return;
    }
    const names = await this.fileSystem.listRecoveryFiles(projectRoot);
    await Promise.all(
      names
        .filter(
          (name) =>
            !preserveFileNames?.has(name) &&
            RECOVERY_FILE_PATTERN.exec(name)?.groups?.projectId === projectId,
        )
        .map((name) =>
          this.fileSystem.removeRecoveryCandidate(
            path.join(this.fileSystem.recoveryDirectory(projectRoot), name),
          ),
        ),
    );
  }

  async assertDiscarded(
    rawProjectRoot: string,
    rawProject: Project,
    options?: RecoveryAssertDiscardedOptions,
  ): Promise<void> {
    const projectRoot = path.resolve(rawProjectRoot);
    const project = ProjectSchema.parse(rawProject);
    try {
      const names = await this.fileSystem.listRecoveryFiles(projectRoot);
      if (options?.onlyFileNames) {
        const remaining = names.filter(
          (name) =>
            options.onlyFileNames!.has(name) ||
            [...options.onlyFileNames!].some((owned) =>
              name.startsWith(`.${owned}.`),
            ),
        );
        if (remaining.length > 0) {
          throw new Error(
            `Scoped session recovery artifacts remain: ${remaining.join(', ')}`,
          );
        }
        return;
      }
      const artifacts = names.filter((name) => name.includes(project.id));
      const latest = await this.detectLatest(projectRoot, project);
      if (artifacts.length > 0 || latest !== null) {
        throw new Error(
          `Recovery artifacts remain: ${artifacts.join(', ') || latest?.recoveryFilePath}`,
        );
      }
    } catch (error) {
      throw this.mapError(
        'RECOVERY_CLEANUP_FAILED',
        projectRoot,
        'verify discarded recovery snapshots',
        error,
      );
    }
  }

  private fileName(projectId: string, savedAtMs: number): string {
    return `${projectId}.${savedAtMs}.recovery.json`;
  }

  private async removeOlderRecoveries(
    projectRoot: string,
    projectId: string,
    currentFileName: string,
    options?: RecoveryRetentionOptions,
  ): Promise<void> {
    const preserveFileNames = options?.preserveFileNames;
    if (options?.onlyFileNames) {
      const targets = [...options.onlyFileNames].filter(
        (name) =>
          name !== currentFileName &&
          !preserveFileNames?.has(name) &&
          RECOVERY_FILE_PATTERN.exec(name)?.groups?.projectId === projectId,
      );
      await Promise.all(
        targets.map((name) =>
          this.fileSystem.removeRecoveryCandidate(
            path.join(this.fileSystem.recoveryDirectory(projectRoot), name),
          ),
        ),
      );
      return;
    }
    const names = await this.fileSystem.listRecoveryFiles(projectRoot);
    await Promise.all(
      names
        .filter(
          (name) =>
            name !== currentFileName &&
            !preserveFileNames?.has(name) &&
            RECOVERY_FILE_PATTERN.exec(name)?.groups?.projectId === projectId,
        )
        .map((name) =>
          this.fileSystem.removeRecoveryCandidate(
            path.join(this.fileSystem.recoveryDirectory(projectRoot), name),
          ),
        ),
    );
  }

  private assertRecoveryPath(
    projectRoot: string,
    rawRecoveryFilePath: string,
  ): string {
    const recoveryFilePath = path.resolve(rawRecoveryFilePath);
    const recoveryDirectory = path.resolve(
      this.fileSystem.recoveryDirectory(projectRoot),
    );
    if (
      path.dirname(recoveryFilePath) !== recoveryDirectory ||
      !RECOVERY_FILE_PATTERN.test(path.basename(recoveryFilePath))
    ) {
      throw new RecoveryServiceError(
        'RECOVERY_INVALID',
        projectRoot,
        `Recovery path is outside the project recovery directory: ${recoveryFilePath}`,
      );
    }
    return recoveryFilePath;
  }

  private async tryReadCandidate(
    projectRoot: string,
    recoveryFilePath: string,
    expectedProjectId: string,
  ): Promise<ParsedRecoveryCandidate | null> {
    try {
      const parsed = await this.readCandidate(
        projectRoot,
        recoveryFilePath,
        expectedProjectId,
      );
      return parsed.candidate.projectId === expectedProjectId ? parsed : null;
    } catch {
      return null;
    }
  }

  private async readCandidate(
    projectRoot: string,
    recoveryFilePath: string,
    expectedProjectId?: string,
  ): Promise<ParsedRecoveryCandidate> {
    let serialized: string;
    try {
      serialized = await this.fileSystem.readText(recoveryFilePath);
    } catch (error) {
      const nodeCode = (error as NodeJS.ErrnoException | null)?.code;
      if (nodeCode === 'ENOENT' || nodeCode === 'ENOTDIR') {
        throw new RecoveryServiceError(
          'RECOVERY_NOT_FOUND',
          projectRoot,
          `Recovery file no longer exists: ${recoveryFilePath}`,
          {
            cause: error,
            details: `${nodeCode}: ${recoveryFilePath}`,
          },
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new RecoveryServiceError(
        'RECOVERY_READ_FAILED',
        projectRoot,
        `Cannot read recovery file ${recoveryFilePath}: ${message}`,
        {
          cause: error,
          details: `${nodeCode ?? 'IO'}: ${message} (${recoveryFilePath})`,
        },
      );
    }

    let raw: unknown;
    try {
      raw = JSON.parse(serialized);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new RecoveryServiceError(
        'RECOVERY_INVALID',
        projectRoot,
        `Recovery file is not valid JSON: ${recoveryFilePath}`,
        {
          cause: error,
          details: `JSON syntax error: ${message} (${recoveryFilePath})`,
        },
      );
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new RecoveryServiceError(
        'RECOVERY_SCHEMA_INVALID',
        projectRoot,
        `Recovery file has invalid structure: ${recoveryFilePath}`,
        {
          details: `Expected JSON object (${recoveryFilePath})`,
        },
      );
    }

    const record = raw as Record<string, unknown>;
    if (record.schemaVersion === RECOVERY_SHOT_DELTA_VERSION) {
      return this.readShotDelta(projectRoot, recoveryFilePath, record, expectedProjectId);
    }
    if (
      'schemaVersion' in record &&
      record.schemaVersion !== RECOVERY_SCHEMA_VERSION
    ) {
      throw new RecoveryServiceError(
        'RECOVERY_UNSUPPORTED_VERSION',
        projectRoot,
        `Recovery file schema version ${String(record.schemaVersion)} is not supported.`,
        {
          details: `envelope.schemaVersion=${String(record.schemaVersion)}, expected=${RECOVERY_SCHEMA_VERSION} (${recoveryFilePath})`,
        },
      );
    }

    if (expectedProjectId) {
      const rawProjectId =
        typeof record.projectId === 'string' ? record.projectId : null;
      const nestedProject =
        record.project !== null &&
        typeof record.project === 'object' &&
        !Array.isArray(record.project)
          ? (record.project as Record<string, unknown>)
          : null;
      const nestedProjectId =
        nestedProject && typeof nestedProject.id === 'string'
          ? nestedProject.id
          : null;
      if (
        (rawProjectId !== null && rawProjectId !== expectedProjectId) ||
        (nestedProjectId !== null && nestedProjectId !== expectedProjectId)
      ) {
        const actualId = rawProjectId ?? nestedProjectId ?? 'unknown';
        throw new RecoveryServiceError(
          'RECOVERY_PROJECT_MISMATCH',
          projectRoot,
          `Cannot restore recovery at ${recoveryFilePath}: recovery project ID ${actualId} does not match current project ID ${expectedProjectId}.`,
          {
            details: `projectId=${actualId}, expected=${expectedProjectId} (${recoveryFilePath})`,
          },
        );
      }
    }

    let parsedRaw: unknown = raw;
    if (
      record.project !== null &&
      typeof record.project === 'object' &&
      !Array.isArray(record.project) &&
      'schemaVersion' in record.project &&
      (record.project as Record<string, unknown>).schemaVersion !== undefined
    ) {
      let detectedProjectVersion: number;
      try {
        detectedProjectVersion = detectSchemaVersion(record.project);
      } catch (error) {
        if (error instanceof UnsupportedSchemaVersionError) {
          throw new RecoveryServiceError(
            'RECOVERY_UNSUPPORTED_VERSION',
            projectRoot,
            `Recovery snapshot project version is not supported: ${error.message}`,
            {
              cause: error,
              details: `${error.message} (${recoveryFilePath})`,
            },
          );
        }
        throw error;
      }
      if (detectedProjectVersion === 48 || detectedProjectVersion === 49) {
        try {
          parsedRaw = { ...record, project: upgradeV48ShotMotion(record.project) };
        } catch (error) {
          if (error instanceof ZodError) {
            const issuePath = error.issues[0]?.path.join('.') || 'project';
            const issueMessage = error.issues[0]?.message ?? error.message;
            throw new RecoveryServiceError(
              'RECOVERY_SCHEMA_INVALID',
              projectRoot,
              `Recovery file failed schema validation (${issuePath}): ${issueMessage}`,
              {
                cause: error,
                details: `ZodError at ${issuePath}: ${issueMessage} (${recoveryFilePath})`,
              },
            );
          }
          throw error;
        }
      } else if (detectedProjectVersion !== PROJECT_SCHEMA_VERSION) {
        throw new RecoveryServiceError(
          'RECOVERY_UNSUPPORTED_VERSION',
          projectRoot,
          `Recovery snapshot project version ${detectedProjectVersion} does not match supported version ${PROJECT_SCHEMA_VERSION}.`,
          {
            details: `project.schemaVersion=${detectedProjectVersion}, expected=${PROJECT_SCHEMA_VERSION} (${recoveryFilePath})`,
          },
        );
      }
    }

    try {
      const envelope = RecoveryEnvelopeSchema.parse(parsedRaw);
      return {
        // The envelope already owns a validated Project. Validate the derived
        // filesystem receipt without copying or validating the document again.
        candidate: {
          ...RecoveryCandidateHeaderSchema.parse({
            projectRoot,
            recoveryFilePath,
            projectId: envelope.projectId,
            savedAtMs: envelope.savedAtMs,
          }),
          project: envelope.project,
        },
        baseFormalModifiedAtMs: envelope.baseFormalModifiedAtMs,
      };
    } catch (error) {
      if (error instanceof ZodError) {
        const issuePath = error.issues[0]?.path.join('.') || 'root';
        const issueMessage = error.issues[0]?.message ?? error.message;
        throw new RecoveryServiceError(
          'RECOVERY_SCHEMA_INVALID',
          projectRoot,
          `Recovery file failed schema validation (${issuePath}): ${issueMessage}`,
          {
            cause: error,
            details: `ZodError at ${issuePath}: ${issueMessage} (${recoveryFilePath})`,
          },
        );
      }
      throw error;
    }
  }

  private async readShotDelta(
    projectRoot: string, recoveryFilePath: string, record: Record<string, unknown>, expectedProjectId?: string,
  ): Promise<ParsedRecoveryCandidate> {
    if (expectedProjectId && typeof record.projectId === 'string' && record.projectId !== expectedProjectId) {
      throw new RecoveryServiceError('RECOVERY_PROJECT_MISMATCH', projectRoot, 'Recovery delta belongs to another Project.');
    }
    try {
      const delta = RecoveryShotDeltaSchema.parse(record);
      if (path.basename(recoveryFilePath) !== this.fileName(delta.projectId, delta.savedAtMs)) {
        throw new Error('Recovery delta filename does not match its identity.');
      }
      const checkpointJson = await this.fileSystem.readRecoveryCheckpoint(
        projectRoot, recoveryFilePath, delta.checkpointNonce, delta.checkpointSha256,
      );
      const checkpoint = RecoveryDeltaCheckpointSchema.parse(JSON.parse(checkpointJson));
      // A checkpoint is a complete project, not another delta or a reference
      // back to current project.json (external saves may already have changed it).
      const project = materializeRecoveryShotDelta(checkpoint, delta);
      return {
        candidate: {
          ...RecoveryCandidateHeaderSchema.parse({
            projectRoot, recoveryFilePath, projectId: delta.projectId, savedAtMs: delta.savedAtMs,
          }),
          project,
        },
        baseFormalModifiedAtMs: delta.baseFormalModifiedAtMs,
      };
    } catch (error) {
      if (error instanceof UnsupportedSchemaVersionError) {
        throw new RecoveryServiceError(
          'RECOVERY_UNSUPPORTED_VERSION', projectRoot,
          'The Project version in this recovery checkpoint is not supported.', { cause: error },
        );
      }
      throw new RecoveryServiceError(
        'RECOVERY_SCHEMA_INVALID', projectRoot,
        'Cannot validate the recovery delta and its self-contained checkpoint.', { cause: error },
      );
    }
  }

  private mapError(
    code: RecoveryErrorCode,
    projectRoot: string,
    action: string,
    error: unknown,
  ): RecoveryServiceError {
    if (error instanceof RecoveryServiceError) return error;
    return new RecoveryServiceError(
      code,
      projectRoot,
      `Cannot ${action} for ${projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
