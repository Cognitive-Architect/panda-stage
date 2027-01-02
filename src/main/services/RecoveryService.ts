import { constants as bufferLimits } from 'node:buffer';
import { lstatSync } from 'node:fs';
import { selectedSourceVersion } from './selected-source-version';
import { readPortableFile } from './portable-project-seal';
import { pinOwnedDirectory } from './owned-directory';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ZodError } from 'zod';
import {
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  UnsupportedSchemaVersionError,
  detectSchemaVersion,
  migrateProject,
  type Project,
} from '../../domain';
import { hydrateProjectFile } from './project-structure-files';
import { readShotTake } from '../../domain/services/RehearsalChanges';
import { upgradeV48ShotMotion } from '../../domain/migrations/shot-motion-v48';
import {
  RECOVERY_SCHEMA_VERSION,
  RecoveryCandidateHeaderSchema,
  RecoveryEnvelopeHeaderSchema,
  RecoveryEnvelopeSchema,
  type RecoveryCandidate,
  type RecoveryEditingContext,
  type RecoveryErrorCode,
  type RecoveryProtectedCopyRequest, type RecoveryHistoricalNotesRequest,
} from '../../shared/recovery-api';
import {
  RecoveryFileSystemService, recoveryCheckpointDigest, recoveryCheckpointPath,
} from './RecoveryFileSystemService';
import {
  RECOVERY_METADATA_DELTA_VERSION, RECOVERY_SHOT_DELTA_VERSION, RecoveryDeltaCheckpointSchema, RecoveryShotDeltaSchema,
  encodeRecoveryShotDelta, materializeRecoveryShotDelta,
  type RecoveryCheckpoint, type RecoveryHeader,
} from './recovery-shot-delta';
import { RecoverySnapshotEncoder } from './recovery-snapshot-encoder';

// A delta's checkpoint may legitimately be linked to an earlier snapshot.
// Pin even that link count until the complete candidate has been decoded.
function recoveryWitness(file: string, checkpoint = false) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || (!checkpoint && stat.nlink !== 1n)) throw new Error('Unsafe recovery entry');
  return () => {
    const current = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    return !!current?.isFile() && stat.nlink === current.nlink && selectedSourceVersion(stat) === selectedSourceVersion(current);
  };
}

const RECOVERY_FILE_PATTERN =
  /^(?<projectId>[0-9a-f-]{36})\.(?<savedAtMs>\d+)\.recovery\.json$/iu;

/** A historical draft is not disposable if it is the only retained version
 * of a named Take or finalized approval. Conservative when shared dependencies differ. */
export function hasUnsettledImportantVersion(candidate: Project, formal: Project): boolean {
  if (candidate === formal) return false;
  const takes = candidate.shotTakes ?? [];
  const finals = candidate.shotFinals ?? [];
  if (!takes.length && !finals.length) return false;
  if (candidate.id !== formal.id) return true;
  const same = (left: unknown, right: unknown) =>
    left === right || JSON.stringify(left) === JSON.stringify(right);
  // A version may depend on these shared definitions. Do not claim the formal
  // file protects it if those definitions differ, even if the Take ID matches.
  for (const key of ['assets', 'characters', 'animations', 'compositions', 'sharedScenes', 'voiceProfiles', 'subtitleStyles'] as const) {
    if (!same(candidate[key], formal[key])) return true;
  }
  for (const set of takes) {
    const oldShot = candidate.shots.find(shot => shot.id === set.shotId);
    const savedShot = formal.shots.find(shot => shot.id === set.shotId);
    const savedSet = formal.shotTakes?.find(row => row.shotId === set.shotId);
    if (!oldShot || !savedShot || !savedSet) return true;
    for (const take of set.takes) {
      const saved = savedSet.takes.find(row => row.id === take.id && row.name === take.name);
      if (!saved) return true;
      if (oldShot === savedShot && take.overrides === saved.overrides) continue;
      if (!same(readShotTake(oldShot, take.overrides), readShotTake(savedShot, saved.overrides))) return true;
    }
  }
  return finals.some(final => !formal.shotFinals?.some(saved => same(final, saved)));
}

export interface RecoveryServiceOptions {
  fileSystem?: RecoveryFileSystemService;
  nowMs?: () => number;
}

export interface RecoveryRetentionOptions {
  /** When provided, only remove recovery files whose basenames are in this set. */
  onlyFileNames?: ReadonlySet<string>;
  preserveFileNames?: ReadonlySet<string>;
  /** Already-validated formal project from a completed formal save; avoids re-reading project.json. */
  formalProject?: Project;
}

export interface RecoveryDetectOptions {
  excludeFileNames?: ReadonlySet<string>;
  knownPendingFileNames?: ReadonlySet<string>;
  onUnreadableOnly?: (count: number) => void;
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
  protectedFileNames?: string[];
  cleanupFailures: SessionRecoveryCleanupFailure[];
}

interface ParsedRecoveryCandidate {
  candidate: RecoveryCandidate;
  baseFormalModifiedAtMs: number | undefined;
  baseFormalSha256?: string;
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
  // Main owns immutable save snapshots. Compute once per saved version, not
  // on every incremental recovery write.
  private readonly formalDigests = new WeakMap<Project, string>();

  private formalDigest(project: Project): string {
    let value = this.formalDigests.get(project);
    if (!value) {
      value = recoveryCheckpointDigest(JSON.stringify(project));
      this.formalDigests.set(project, value);
    }
    return value;
  }

  private formalChanged(base: string | undefined, current: Project): boolean {
    return base !== undefined && base !== this.formalDigest(current);
  }

  constructor(options: RecoveryServiceOptions = {}) {
    this.fileSystem = options.fileSystem ?? new RecoveryFileSystemService();
    this.nowMs = options.nowMs ?? Date.now;
  }

  recoveryDirectory(projectRoot: string): string {
    return this.fileSystem.recoveryDirectory(projectRoot);
  }

  editorOwner(root: string) { return this.fileSystem.editorOwner(root); }

  assertTrialOwner(root: string, version?: string) {
    if (!this.fileSystem.matchesTrial(root, version))
      throw new RecoveryServiceError('RECOVERY_CONTEXT_CHANGED', root, '正式稿已变更，请保留当前试改并另存。');
  }

  async writeRecovery(
    rawProjectRoot: string,
    rawProject: Project,
    options?: RecoveryRetentionOptions,
  ): Promise<RecoveryCandidate> {
    const projectRoot = path.resolve(rawProjectRoot);
    const project = ProjectSchema.parse(rawProject);
    const savedAtMs = await this.nextRecoveryTime(projectRoot, project.id, Math.trunc(this.nowMs()));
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
        project,
        fileName,
        options,
      );
      const artifactBytes = await this.fileSystem.recoveryArtifactBytes(projectRoot, recoveryFilePath);
      return { ...RecoveryCandidateHeaderSchema.parse({
        ...(artifactBytes === undefined ? {} : { artifactBytes }),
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
    editingContext?: RecoveryEditingContext,
    baseFormal?: Project,
  ): Promise<SessionRecoveryWriteResult> {
    const projectRoot = path.resolve(rawProjectRoot);
    const checkpointTime = previousCheckpoint
      ? Number(RECOVERY_FILE_PATTERN.exec(previousCheckpoint.candidateName)?.groups?.savedAtMs) : NaN;
    const savedAtMs = await this.nextRecoveryTime(projectRoot, project.id, Math.max(Math.trunc(this.nowMs()), Number.isFinite(checkpointTime) ? checkpointTime + 1 : 0));
    const fileName = this.fileName(project.id, savedAtMs);

    let candidate: RecoveryCandidate;
    let checkpoint: RecoveryCheckpoint;
    let recoveryFilePath: string;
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
        ...(baseFormal && { baseFormalSha256: this.formalDigest(baseFormal) }),
        editingContext,
      });
      const written = await this.publishSessionRecovery(
        projectRoot, fileName, header, project,
        previousCheckpoint && ownedFileNames.has(previousCheckpoint.candidateName) ? previousCheckpoint : undefined,
      );
      checkpoint = written.checkpoint;
      recoveryFilePath = written.recoveryFilePath;
      const artifactBytes = written.artifactBytes;
      candidate = { ...RecoveryCandidateHeaderSchema.parse({
        ...(artifactBytes === undefined ? {} : { artifactBytes }),
        projectRoot,
        recoveryFilePath,
        projectId: project.id,
        savedAtMs,
        ...(editingContext === undefined ? {} : { editingContext }),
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
    const protectedFileNames: string[] = [];
    const cleanupFailures: SessionRecoveryCleanupFailure[] = [];
    const recoveryDir = this.fileSystem.recoveryDirectory(projectRoot);
    for (const targetName of targets) {
      try {
        const target = path.join(recoveryDir, targetName);
        const prior = checkpoint.kind === 'linked' && previousCheckpoint?.candidateName === targetName &&
          (previousCheckpoint.kind === 'full' || await this.fileSystem.hasCurrentManifest(target))
          ? previousCheckpoint.candidateProject ?? previousCheckpoint.project : undefined;
        if (prior ? hasUnsettledImportantVersion(prior, project) : await this.protectFromAutomaticCleanup(projectRoot, target, project)) {
          protectedFileNames.push(targetName);
          continue;
        }
        await this.fileSystem.removeRecoveryCandidate(target);
        removedFileNames.push(targetName);
        if (checkpoint.kind === 'linked' && previousCheckpoint?.candidateName === targetName) {
          await this.fileSystem.refreshCheckpointProofAfterUnlink(
            recoveryCheckpointPath(recoveryFilePath, checkpoint.nonce),
            checkpoint.sha256,
          );
        }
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
      protectedFileNames,
      cleanupFailures,
    };
  }

  private async publishSessionRecovery(
    projectRoot: string,
    fileName: string,
    header: RecoveryHeader,
    project: Project,
    previous?: RecoveryCheckpoint,
  ): Promise<{ recoveryFilePath: string; checkpoint: RecoveryCheckpoint; artifactBytes: number }> {
    const target = path.join(this.fileSystem.recoveryDirectory(projectRoot), fileName);
    if (previous) {
      const nonce = randomUUID();
      const delta = encodeRecoveryShotDelta(header, previous, project, nonce);
      if (delta) {
        const prior = path.join(path.dirname(target), previous.candidateName);
        const source = previous.kind === 'linked' ? recoveryCheckpointPath(prior, previous.nonce) : prior;
        if (await this.fileSystem.linkRecoveryCheckpoint(projectRoot, source, target, nonce, previous.sha256)) {
          try {
            const recoveryFilePath = await this.fileSystem.writeRecoveryAtomically(
              projectRoot, fileName, delta, true, { companionNonce: nonce },
            );
            return {
              recoveryFilePath,
              artifactBytes: Buffer.byteLength(delta) + previous.byteLength,
              checkpoint: { ...previous, candidateName: fileName, kind: 'linked', nonce, candidateProject: project },
            };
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
    const sha256 = recoveryCheckpointDigest(serialized);
    const byteLength = Buffer.byteLength(serialized);
    const recoveryFilePath = await this.fileSystem.writeRecoveryAtomically(
      projectRoot, fileName, serialized, false, { checkpointSha256: sha256 },
    );
    return {
      recoveryFilePath,
      artifactBytes: byteLength,
      checkpoint: {
        candidateName: fileName, kind: 'full', project,
        byteLength, sha256,
      },
    };
  }

  /** Only a locally remembered project ID at this exact path may seed an
   * editor when project.json is unreadable. Never synthesize a saved baseline. */
  async detectDamaged(root: string, id: string): Promise<RecoveryCandidate | null> {
    this.assertTrialOwner(root);
    const directory = this.recoveryDirectory(root);
    const check = pinOwnedDirectory(directory);
    const names = (await this.fileSystem.listRecoveryFiles(root))
      .filter(name => RECOVERY_FILE_PATTERN.exec(name)?.groups?.projectId === id)
      .sort((a, b) => Number(b.split('.')[1]) - Number(a.split('.')[1]));
    let skippedUnreadable = 0;
    for (const name of names) {
      check();
      const file = path.join(directory, name);
      const witnesses: (() => boolean)[] = [];
      const parsed = await this.readCandidate(root, file, id, witnesses).catch(() => null);
      check();
      if (parsed && parsed.candidate.projectId === id && witnesses.every(matches => matches()) &&
          name === this.fileName(id, parsed.candidate.savedAtMs) &&
          !parsed.candidate.project.shots.some(shot => shot.projectedCompositionId)) {
        return { ...parsed.candidate, ...(skippedUnreadable && { skippedUnreadable }) };
      }
      skippedUnreadable++;
    }
    return null;
  }

  async detectLatest(
    rawProjectRoot: string,
    rawFormalProject: Project,
    options?: RecoveryDetectOptions,
  ): Promise<RecoveryCandidate | null> {
    return this.detectOpened(rawProjectRoot, ProjectSchema.parse(rawFormalProject), options);
  }

  /** Formal project is owned and already validated by Main; historical files remain untrusted. */
  async detectOpened(rawProjectRoot: string, formalProject: Project, options?: RecoveryDetectOptions): Promise<RecoveryCandidate | null> {
    const projectRoot = path.resolve(rawProjectRoot);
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
      let skippedUnreadable = 0;
      let latestFresh: RecoveryCandidate | null = null;
      let latestStale: RecoveryCandidate | null = null;
      const protectedVersions: NonNullable<RecoveryCandidate['protectedVersions']> = [];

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
        if (!parsed) { skippedUnreadable++; continue; }
        const { candidate, baseFormalModifiedAtMs } = parsed;
        // Content identity, not a process-local pending set or a wall clock,
        // determines whether this version is the only retained important work.
        const conflict = this.formalChanged(parsed.baseFormalSha256, formalProject);
        const staleAgainstFormal = conflict || candidate.savedAtMs <= formalModifiedAtMs;
        const protectedVersion = conflict || hasUnsettledImportantVersion(candidate.project, formalProject);
        if (protectedVersion) protectedVersions.push({
          recoveryFilePath: candidate.recoveryFilePath, savedAtMs: candidate.savedAtMs,
          staleAgainstFormal,
          snapshotSha256: recoveryCheckpointDigest(JSON.stringify(candidate.project)),
        });
        if (!staleAgainstFormal) {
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
            knownPendingFileNames?.has(name) || protectedVersion
          ) {
            if (!latestStale || candidate.savedAtMs > latestStale.savedAtMs) {
              latestStale = { ...candidate, staleAgainstFormal: true };
            }
          }
        }
      }
      const latest = latestFresh ?? latestStale;
      if (!latest) {
        if (skippedUnreadable) options?.onUnreadableOnly?.(skippedUnreadable);
        return null;
      }
      const artifactBytes = await this.fileSystem.recoveryArtifactBytes(projectRoot, latest.recoveryFilePath);
      return { ...latest, ...(skippedUnreadable && { skippedUnreadable }), ...(latest.project.arsenalNotes?.length ? { snapshotSha256: recoveryCheckpointDigest(JSON.stringify(latest.project)) } : {}), ...(artifactBytes === undefined ? {} : { artifactBytes }),
        ...(protectedVersions.some(row => row.recoveryFilePath === latest.recoveryFilePath) ? { protectedVersion: true } : {}),
        ...(protectedVersions.length ? { protectedVersions: protectedVersions.sort((a, b) => b.savedAtMs - a.savedAtMs || a.recoveryFilePath.localeCompare(b.recoveryFilePath)) } : {}) };
    } catch (error) {
      throw this.mapError(
        'RECOVERY_READ_FAILED',
        projectRoot,
        'detect recovery snapshots',
        error,
      );
    }
  }

  private async readExactHistoricalProject(request: RecoveryHistoricalNotesRequest, formal: Project): Promise<ParsedRecoveryCandidate> {
    const root = path.resolve(request.projectRoot);
    const file = this.assertRecoveryPath(root, request.recoveryFilePath);
    const parsed = await this.readCandidate(root, file, request.projectId);
    const { candidate } = parsed;
    if (formal.id !== request.projectId || candidate.project.id !== request.projectId ||
        candidate.savedAtMs !== request.savedAtMs ||
        recoveryCheckpointDigest(JSON.stringify(candidate.project)) !== request.snapshotSha256) {
      throw new RecoveryServiceError('RECOVERY_CONTEXT_CHANGED', root, 'Historical recovery identity changed; detect again.');
    }
    return parsed;
  }

  async readHistoricalNotes(request: RecoveryHistoricalNotesRequest, formal: Project) {
    const { candidate } = await this.readExactHistoricalProject(request, formal);
    return candidate.project.arsenalNotes ?? [];
  }

  async readProtectedCopy(request: RecoveryProtectedCopyRequest, formal: Project): Promise<Project> {
    const { candidate: { project }, baseFormalSha256 } = await this.readExactHistoricalProject(request, formal);
    if (!this.formalChanged(baseFormalSha256, formal) && !hasUnsettledImportantVersion(project, formal)) {
      throw new RecoveryServiceError('RECOVERY_CONTEXT_CHANGED', request.projectRoot, 'Historical recovery protection changed; detect again.');
    }
    return project;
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
      const { candidate, baseFormalSha256 } = await this.readCandidate(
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
      const current = baseFormalSha256 && migrateProject(await hydrateProjectFile(projectRoot, JSON.parse(
        await this.fileSystem.readText(this.fileSystem.projectFilePath(projectRoot)),
      )));
      if (candidate.savedAtMs <= formalModifiedAtMs || (current && this.formalChanged(baseFormalSha256, current))) {
        throw new RecoveryServiceError(
          'RECOVERY_STALE',
          projectRoot,
          '正式工程与恢复稿的起点已不同。请保留正式工程，将历史快照另存为副本。',
          {
            details: `savedAtMs=${candidate.savedAtMs}, formalModifiedAtMs=${formalModifiedAtMs} (${recoveryFilePath})`,
          },
        );
      }
      const artifactBytes = await this.fileSystem.recoveryArtifactBytes(projectRoot, recoveryFilePath);
      return { ...candidate, ...(artifactBytes === undefined ? {} : { artifactBytes }) };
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
  ): Promise<number | undefined> {
    return (await this.discardCandidateWithReceipt(rawProjectRoot, rawRecoveryFilePath, expectedProjectId)).removedArtifactBytes;
  }

  async discardCandidateWithReceipt(
    rawProjectRoot: string,
    rawRecoveryFilePath: string,
    expectedProjectId: string,
  ) {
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
      // A historically selected candidate may have become unreadable after
      // confirmation. Do not treat corrupt, wrong-project or unsupported
      // contents as disposable. Only the missing manifest case may finish the
      // existing filesystem-owned companion-removal retry.
      const existing = await this.readCandidate(projectRoot, recoveryFilePath, expectedProjectId).catch(error => {
        if (error instanceof RecoveryServiceError && error.code === 'RECOVERY_NOT_FOUND') return null;
        throw error;
      });
      if (existing && (existing.candidate.project.shotTakes?.length || existing.candidate.project.shotFinals?.length)) {
        const formal = migrateProject(await hydrateProjectFile(projectRoot, JSON.parse(await this.fileSystem.readText(this.fileSystem.projectFilePath(projectRoot)))));
        if (hasUnsettledImportantVersion(existing.candidate.project, formal)) {
          throw new Error('This snapshot contains a named or finalized version not proved retained in the formal project. Keep the recovery or save the important version before cleanup.');
        }
      }
      const info = existing ? await this.fileSystem.recoveryArtifactInfo(projectRoot, recoveryFilePath) : undefined;
      const companionName = await this.fileSystem.removeRecoveryCandidate(recoveryFilePath);
      const remaining = await this.fileSystem.listRecoveryFiles(projectRoot);
      if (remaining.includes(fileName) || (companionName && remaining.includes(companionName)) ||
          (info?.companionName && remaining.includes(info.companionName))) {
        throw new Error(`Recovery artifact remains: ${fileName}`);
      }
      // Even the last directory entry does not prove physical space was freed.
      return {
        removedArtifactBytes: info?.bytes,
        storageStatus: info?.shared ? 'shared-at-removal' as const : 'unknown' as const,
      };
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
  ): Promise<ReadonlySet<string>> {
    const projectRoot = path.resolve(rawProjectRoot);
    const names = options?.onlyFileNames ?? await this.fileSystem.listRecoveryFiles(projectRoot);
    const targets = [...names].filter(name => !options?.preserveFileNames?.has(name) &&
      RECOVERY_FILE_PATTERN.exec(name)?.groups?.projectId === projectId);
    if (!targets.length) return new Set();
    const formal = options?.formalProject
      ?? migrateProject(await hydrateProjectFile(projectRoot, JSON.parse(await this.fileSystem.readText(this.fileSystem.projectFilePath(projectRoot)))));
    if (formal.id !== projectId) throw new Error('Formal project identity changed before recovery cleanup.');
    return this.cleanupRecoveriesAgainst(projectRoot, targets, formal);
  }

  private async protectFromAutomaticCleanup(projectRoot: string, target: string, replacement: Project): Promise<boolean> {
    // A missing manifest can be the retry of interrupted companion cleanup.
    // Let the existing filesystem owner finish only that exact removal.
    try {
      const { candidate } = await this.readCandidate(projectRoot, target, replacement.id);
      return hasUnsettledImportantVersion(candidate.project, replacement);
    } catch (error) {
      if (error instanceof RecoveryServiceError && error.code === 'RECOVERY_NOT_FOUND') return false;
      // Unreadable historical material cannot prove it is safe to discard.
      return true;
    }
  }

  private async cleanupRecoveriesAgainst(projectRoot: string, names: readonly string[], replacement: Project): Promise<ReadonlySet<string>> {
    const retained = new Set<string>();
    for (const name of names) {
      const target = path.join(this.fileSystem.recoveryDirectory(projectRoot), name);
      if (await this.protectFromAutomaticCleanup(projectRoot, target, replacement)) retained.add(name);
      else await this.fileSystem.removeRecoveryCandidate(target);
    }
    return retained;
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

  private async nextRecoveryTime(projectRoot: string, projectId: string, proposed: number): Promise<number> {
    let next = proposed;
    // Never overwrite an unrelated manifest after a clock collision. A direct
    // pathname probe keeps ordinary autosave independent of a failed directory scan.
    while (await this.fileSystem.recoveryFileExists(projectRoot, this.fileName(projectId, next))) next++;
    return next;
  }

  private fileName(projectId: string, savedAtMs: number): string {
    return `${projectId}.${savedAtMs}.recovery.json`;
  }

  private async removeOlderRecoveries(
    projectRoot: string,
    project: Project,
    currentFileName: string,
    options?: RecoveryRetentionOptions,
  ): Promise<void> {
    const names = options?.onlyFileNames ?? await this.fileSystem.listRecoveryFiles(projectRoot);
    const targets = [...names].filter(name => name !== currentFileName &&
      !options?.preserveFileNames?.has(name) &&
      RECOVERY_FILE_PATTERN.exec(name)?.groups?.projectId === project.id);
    await this.cleanupRecoveriesAgainst(projectRoot, targets, project);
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
    witnesses?: (() => boolean)[],
  ): Promise<ParsedRecoveryCandidate> {
    let serialized: string;
    try {
      if (witnesses) {
        witnesses.push(recoveryWitness(recoveryFilePath));
        serialized = (await readPortableFile(path.dirname(recoveryFilePath), [path.basename(recoveryFilePath)], bufferLimits.MAX_STRING_LENGTH)).toString('utf8');
      } else serialized = await this.fileSystem.readText(recoveryFilePath);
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
    if (record.schemaVersion === RECOVERY_SHOT_DELTA_VERSION || record.schemaVersion === RECOVERY_METADATA_DELTA_VERSION) {
      return this.readShotDelta(projectRoot, recoveryFilePath, record, expectedProjectId, witnesses);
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
            ...(envelope.editingContext === undefined ? {} : { editingContext: envelope.editingContext }),
          }),
          project: envelope.project,
        },
        baseFormalModifiedAtMs: envelope.baseFormalModifiedAtMs,
        baseFormalSha256: envelope.baseFormalSha256,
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
    witnesses?: (() => boolean)[],
  ): Promise<ParsedRecoveryCandidate> {
    if (expectedProjectId && typeof record.projectId === 'string' && record.projectId !== expectedProjectId) {
      throw new RecoveryServiceError('RECOVERY_PROJECT_MISMATCH', projectRoot, 'Recovery delta belongs to another Project.');
    }
    try {
      const delta = RecoveryShotDeltaSchema.parse(record);
      if (path.basename(recoveryFilePath) !== this.fileName(delta.projectId, delta.savedAtMs)) {
        throw new Error('Recovery delta filename does not match its identity.');
      }
      witnesses?.push(recoveryWitness(recoveryCheckpointPath(recoveryFilePath, delta.checkpointNonce), true));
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
            ...(delta.editingContext === undefined ? {} : { editingContext: delta.editingContext }),
          }),
          project,
        },
        baseFormalModifiedAtMs: delta.baseFormalModifiedAtMs,
        baseFormalSha256: delta.baseFormalSha256,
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
