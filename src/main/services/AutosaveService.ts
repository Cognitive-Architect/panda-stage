import { HistoryStore } from '../../history/HistoryStore';
import { ProjectCommand } from '../../history/commands/ProjectCommand';
import { prepareEditorCommit } from '../../domain/prepare-editor-commit';
import { DialogueService } from '../../domain/services/DialogueService';
import { areJsonValuesEqual, sameSerializedValue } from '../../shared/json-value-equality';
import { tryParseProjectEdit } from '../../domain/models/project';
import { mapShotOffsets } from '../../shared/export-types';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { PathService } from './PathService';
import {
  ProjectSchema,
  reconcileFlaGraphicLayerOverrides,
  type Project,
} from '../../domain';
import {
  AUTOSAVE_INTERVAL_MS,
  type AutosaveTrackRequest,
  type AutosaveShotUpdateRequest,
  type RecoveryCandidate,
  type RecoveryEditingContext,
  type RecoveryError,
} from '../../shared/recovery-api';
import {
  RecoveryService,
  RecoveryServiceError,
  hasUnsettledImportantVersion,
} from './RecoveryService';
import { ProjectOperationCoordinator } from './ProjectOperationCoordinator';
import { pinOwnedDirectory } from './owned-directory';
import { claimEditorLease, hasEditorLease } from './local-profile-lease';
import type { ProjectSaveSource } from './ProjectService';
import type { ProjectTrackedSaveRequest } from '../../shared/project-api';
import type { RecoveryCheckpoint } from './recovery-shot-delta';

const RECOVERY_FILE_PATTERN =
  /^(?<projectId>[0-9a-f-]{36})\.(?<savedAtMs>\d+)\.recovery\.json$/iu;

interface IssuedRestoreReceipt {
  token: string;
  projectRoot: string;
  projectId: string;
  openInstanceId: number | null;
  recoveryFilePath: string;
  fileName: string;
  issuedAtRevision: number;
  restoredProject: Project;
}

type IntervalHandle = ReturnType<typeof setInterval>;

export interface AutosaveClock {
  setInterval(callback: () => void, intervalMs: number): IntervalHandle;
  clearInterval(handle: IntervalHandle): void;
}

interface SavedVersion {
  // Accepted writes survive ordinary newer edits, not an ownership discontinuity.
  recoveryOnly?: boolean;
  writeEpoch?: number;
  pinRecovery?: () => () => void;
  project: Project;
  revision: number;
  directory?: { root: string; check: () => void };
}

/** Stable owner identity across edits and rollback of this particular open. */
export type EditorSaveOwner = Readonly<SavedVersion>;

function savedVersion(projectRoot: string, request: AutosaveTrackRequest): SavedVersion {
  const saved: SavedVersion = { project: request.project, revision: request.revision };
  try {
    const root = realpathSync.native(projectRoot);
    saved.directory = { root, check: pinOwnedDirectory(root) };
  } catch { /* Keep editing and save-as available, never mutate an unverified root. */ }
  return saved;
}

function recoveryRoot(session: AutosaveSession): string {
  const directory = session.saved.directory;
  try {
    if (!directory) throw Error('无法确认打开时的工程目录。');
    directory.check();
    return directory.root;
  } catch (cause) {
    throw new RecoveryServiceError('RECOVERY_CONTEXT_CHANGED', session.projectRoot,
      '原工程目录已变化，未写入或清理恢复文件。请另存副本。', { cause });
  }
}

interface AutosaveSession {
  readonly history: HistoryStore;
  disconnected?: boolean;
  projectRoot: string;
  project: Project;
  saved: SavedVersion;
  openToken?: string;
  releaseRecovery?: () => void;
  releaseLease?: () => void;
  releaseDirtyLease?: () => void;
  openInstanceId: number | null;
  updateToken: string;
  dirty: boolean;
  revision: number;
  lastSavedRevision: number;
  timer: IntervalHandle;
  inFlight: Promise<void> | null;
  recoveryCleanup: Promise<void> | null;
  discarding: boolean;
  resumedRoot?: string;
  sessionWrittenFileNames: Set<string>;
  recoveryCheckpoint?: RecoveryCheckpoint;
  editingContext?: RecoveryEditingContext;
  importantCheckpoints: Map<number, { project: Project; editingContext?: RecoveryEditingContext }>;
  adoptedRecoveryFileNames: Set<string>;
  knownPendingHistoricalFileNames: Set<string>;
  issuedRestoreReceipts: Map<string, IssuedRestoreReceipt>;
}

function syncEditorLeases(session: AutosaveSession, dirty: boolean): void {
  const root = session.saved.directory?.root;
  if (root) session.releaseLease ??= claimEditorLease(root);
  if (root && dirty) session.releaseDirtyLease ??= claimEditorLease(root, true);
  else if (session.releaseDirtyLease) {
    session.releaseDirtyLease();
    session.releaseDirtyLease = undefined;
  }
  session.dirty = dirty;
}

export interface AutosaveServiceOptions {
  recoveryService: RecoveryService;
  clock?: AutosaveClock;
  onError?: (error: RecoveryError) => void;
  coordinator?: ProjectOperationCoordinator;
  onSnapshotChange?: (root: string, projectId: string, instanceId: number | null, revision: number) => void;
}

const defaultClock: AutosaveClock = {
  setInterval: (callback, intervalMs) =>
    setInterval(callback, intervalMs),
  clearInterval: (handle) => clearInterval(handle),
};

export class AutosaveService {
  private readonly recoveryService: RecoveryService;
  private readonly clock: AutosaveClock;
  private readonly onError: (error: RecoveryError) => void;
  private readonly sessions = new Map<string, AutosaveSession>();
  private readonly paths = new PathService();

  // Keep ordinary sessions keyed by their exact registered path. Only a
  // successful recovery resume can authorize a second spelling for this owner.
  private sessionAt(root: string) {
    return this.sessions.get(root) ?? (process.platform === 'win32'
      ? [...this.sessions.values()].find(session => session.resumedRoot === root)
      : undefined);
  }

  // A guarded close/switch may roll back after teardown. The temporary
  // target has no editor instance and must not displace this owner.
  private stoppedEditor?: Pick<AutosaveSession, 'projectRoot' | 'openInstanceId' | 'saved' | 'openToken' | 'revision'>;
  private readonly coordinator: ProjectOperationCoordinator;
  private readonly onSnapshotChange?: AutosaveServiceOptions['onSnapshotChange'];

  constructor(options: AutosaveServiceOptions) {
    this.recoveryService = options.recoveryService;
    this.onSnapshotChange = options.onSnapshotChange;
    this.clock = options.clock ?? defaultClock;
    this.onError = options.onError ?? (() => undefined);
    this.coordinator =
      options.coordinator ?? new ProjectOperationCoordinator();
  }

  track(rawRequest: AutosaveTrackRequest): void {
    this.trackValidated(this.parseRequest(rawRequest));
  }

  /** One-shot Main handoff; never accepts a renderer-supplied project. */
  trackOpened(projectRoot: string, project: Project, openInstanceId: number, openToken: string, recoveryOnly = false): string {
    if (this.sessionAt(path.resolve(projectRoot))) throw Error('工程已在编辑，请重新核对。');
    this.trackValidated({ projectRoot, project, openInstanceId, revision: 0, dirty: false });
    const session = this.sessionAt(path.resolve(projectRoot))!;
    session.openToken = openToken;
    if (recoveryOnly) session.saved.recoveryOnly = true;
    this.onSnapshotChange?.(session.projectRoot, project.id, openInstanceId, 0);
    return session.updateToken;
  }

  /** A damaged formal file cannot authorize registration. Resume only its
   * existing, pinned recovery owner after an interrupted close or switch. */
  resumeDamaged(request: import('../../shared/recovery-api').OpenedTrackRequest): void {
    const { projectRoot, projectId, openToken, openInstanceId, resume } = request;
    const root = this.paths.resolve(projectRoot);
    const owner = this.sessionAt(root) ??
      [...this.sessions.values()].find(session => session.saved.recoveryOnly && this.paths.same(session.projectRoot, root)) ??
      this.stoppedEditor;
    if (!resume || request.cancel || !owner?.saved.recoveryOnly || !owner.saved.directory ||
        !this.paths.same(owner.projectRoot, root) || owner.openInstanceId !== openInstanceId || owner.openToken !== openToken ||
        owner.saved.project.id !== projectId || resume.project.id !== projectId ||
        resume.project.createdAt !== owner.saved.project.createdAt || resume.revision < owner.revision ||
        resume.revision < owner.saved.revision) throw Error('恢复会话已变化，无法继续自动保存。');
    owner.saved.directory.check();
    this.trackValidated({ ...resume, projectRoot: owner.projectRoot, openInstanceId });
    const resumed = this.sessions.get(owner.projectRoot)!;
    resumed.openToken = openToken;
    resumed.resumedRoot = root;
  }

  /** A lost opening reply can only retract that untouched provisional registration. */
  cancelOpened(request: import('../../shared/recovery-api').OpenedTrackRequest): void {
    const session = this.sessionAt(path.resolve(request.projectRoot));
    if (!session || session.openToken !== request.openToken || session.openInstanceId !== request.openInstanceId ||
        session.project.id !== request.projectId || session.dirty || session.revision !== 0) return;
    this.clock.clearInterval(session.timer);
    this.releaseEditor(session, false);
  }

  private trackValidated(request: AutosaveTrackRequest): void {
    const projectRoot = path.resolve(request.projectRoot);
    const existing = this.sessionAt(projectRoot);
    if ([...this.sessions.values()].some(other => other.disconnected)) {
      throw new RecoveryServiceError('RECOVERY_CONTEXT_CHANGED', projectRoot, '请先接回原会话。');
    }
    if (existing) {
      this.applyUpdate(existing, request);
      return;
    }

    const stopped = this.stoppedEditor;
    const rollback = stopped && stopped.projectRoot === projectRoot && stopped.openInstanceId === request.openInstanceId &&
      stopped.saved.project.id === request.project.id && stopped.saved.revision <= request.revision;
    const saved = rollback ? stopped.saved : savedVersion(projectRoot, request);
    if (saved.directory) saved.pinRecovery ??= this.recoveryService.editorOwner?.(saved.directory.root);
    if (saved.directory && [...this.sessions.values()].some(other => other.saved.directory &&
        this.paths.same(other.saved.directory.root, saved.directory!.root))) {
      throw new RecoveryServiceError('RECOVERY_CONTEXT_CHANGED', projectRoot, '同一工程已从另一位置打开，请先接回原会话。');
    }
    this.stoppedEditor = undefined;
    const session: AutosaveSession = {
      history: new HistoryStore(),
      releaseRecovery: saved.pinRecovery?.(),
      projectRoot,
      project: request.project,
      saved,
      openInstanceId: request.openInstanceId ?? null,
      updateToken: randomUUID(),
      dirty: request.dirty,
      editingContext: request.editingContext,
      importantCheckpoints: new Map(),
      revision: request.revision,
      lastSavedRevision: request.dirty
        ? request.revision - 1
        : request.revision,
      timer: this.clock.setInterval(() => {
        void this.tick(projectRoot).catch((error: unknown) => {
          this.onError(this.toRecoveryError(projectRoot, error));
        });
      }, AUTOSAVE_INTERVAL_MS),
      inFlight: null,
      recoveryCleanup: null,
      discarding: false,
      sessionWrittenFileNames: new Set<string>(),
      adoptedRecoveryFileNames: new Set<string>(),
      knownPendingHistoricalFileNames: new Set<string>(),
      issuedRestoreReceipts: new Map<string, IssuedRestoreReceipt>(),
    };
    syncEditorLeases(session, request.dirty);
    this.sessions.set(projectRoot, session);
  }

  /** Resolve the selected project's recovery address through its existing
   * owner. A lexical alias is accepted only while it still pins this open's
   * physical root, and only for that owner's exact recovery directory. */
  private matchesRestoreOwner(session: AutosaveSession, recoveryFilePath: string): boolean {
    try {
      const physicalRoot = recoveryRoot(session);
      if (path.relative(physicalRoot, realpathSync.native(session.projectRoot)) !== '') return false;
      const physicalRecovery = path.resolve(this.recoveryService.recoveryDirectory(physicalRoot));
      const directory = path.dirname(recoveryFilePath);
      if (path.relative(physicalRecovery, directory) === '') return true;
      const lexicalRecovery = path.resolve(this.recoveryService.recoveryDirectory(session.projectRoot));
      return path.relative(lexicalRecovery, directory) === '' &&
        path.relative(physicalRecovery, realpathSync.native(directory)) === '';
    } catch { return false; }
  }

  issueRestoreAdoptionToken(
    rawProjectRoot: string,
    candidate: RecoveryCandidate,
  ): string | null {
    const projectRoot = path.resolve(rawProjectRoot);
    const session = this.sessionAt(projectRoot);
    if (!session || session.project.id !== candidate.projectId) return null;
    const recoveryFilePath = path.resolve(candidate.recoveryFilePath);
    const fileName = path.basename(recoveryFilePath);
    const match = RECOVERY_FILE_PATTERN.exec(fileName);
    if (
      !this.matchesRestoreOwner(session, recoveryFilePath) ||
      match?.groups?.projectId !== session.project.id
    ) {
      return null;
    }
    const restoredProject = ProjectSchema.parse(candidate.project);
    if (restoredProject.id !== session.project.id) return null;
    const token = randomUUID();
    session.issuedRestoreReceipts.set(token, {
      token,
      projectRoot: session.projectRoot,
      projectId: session.project.id,
      openInstanceId: session.openInstanceId,
      recoveryFilePath,
      fileName,
      issuedAtRevision: session.revision,
      restoredProject,
    });
    return token;
  }

  recordKnownPendingHistoricalFile(
    rawProjectRoot: string,
    rawRecoveryFilePath: string,
  ): void {
    const projectRoot = path.resolve(rawProjectRoot);
    const session = this.sessionAt(projectRoot);
    if (!session) return;
    const fileName = path.basename(rawRecoveryFilePath);
    if (!session.sessionWrittenFileNames.has(fileName)) {
      session.knownPendingHistoricalFileNames.add(fileName);
    }
  }

  getKnownPendingHistoricalFileNames(
    rawProjectRoot: string,
  ): ReadonlySet<string> {
    const session = this.sessionAt(path.resolve(rawProjectRoot));
    return session
      ? new Set(session.knownPendingHistoricalFileNames)
      : new Set<string>();
  }

  getSessionWrittenRecoveryFileNames(
    rawProjectRoot: string,
  ): ReadonlySet<string> {
    const session = this.sessionAt(path.resolve(rawProjectRoot));
    return session
      ? new Set(session.sessionWrittenFileNames)
      : new Set<string>();
  }

  getSettledRecoveryFileNames(
    rawProjectRoot: string,
    source: ProjectSaveSource,
    committedRevision?: number,
  ): ReadonlySet<string> | null {
    const session = this.sessionAt(path.resolve(rawProjectRoot));
    if (!session) return null;
    // A newer recovery can already exist before the waiting save acquires the lock.
    if (committedRevision !== undefined && committedRevision < session.revision) return new Set();
    if (source === 'transaction') {
      return new Set(session.sessionWrittenFileNames);
    }
    return new Set([
      ...session.sessionWrittenFileNames,
      ...session.adoptedRecoveryFileNames,
    ]);
  }

  markRecoverySettled(
    rawProjectRoot: string,
    settledFileNames: ReadonlySet<string>,
  ): void {
    const session = this.sessionAt(path.resolve(rawProjectRoot));
    if (!session) return;
    for (const fileName of settledFileNames) {
      session.sessionWrittenFileNames.delete(fileName);
      if (session.recoveryCheckpoint?.candidateName === fileName) session.recoveryCheckpoint = undefined;
      session.adoptedRecoveryFileNames.delete(fileName);
      session.knownPendingHistoricalFileNames.delete(fileName);
    }
  }

  /** Ownership ends, not the retained artifact. Make it visible to normal historical detection. */
  retainHistoricalRecoveryFiles(rawProjectRoot: string, fileNames: ReadonlySet<string>): void {
    const session = this.sessionAt(path.resolve(rawProjectRoot));
    if (!session) return;
    for (const fileName of fileNames) {
      session.sessionWrittenFileNames.delete(fileName);
      if (session.recoveryCheckpoint?.candidateName === fileName) session.recoveryCheckpoint = undefined;
      session.adoptedRecoveryFileNames.delete(fileName);
      session.knownPendingHistoricalFileNames.add(fileName);
    }
  }

  update(rawRequest: AutosaveTrackRequest): string {
    const request = this.parseRequest(rawRequest);
    const projectRoot = path.resolve(request.projectRoot);
    const session = this.sessionAt(projectRoot);
    if (!session) {
      throw new Error(`Autosave session is not tracked: ${projectRoot}`);
    }
    // A named Take/approval changes a formal version identity, not just an
    // ordinary timeline edit. Queue its existing recovery checkpoint now.
    const versionIdentity = (project: Project) => JSON.stringify([
      project.shotTakes?.map(set => [set.shotId, set.activeId, set.takes.map(take => [take.id, take.name])]),
      project.shotFinals,
    ]);
    const versionChanged = versionIdentity(session.project) !== versionIdentity(request.project);
    const adoptedName = request.adoptedRecoveryFilePath ? path.basename(request.adoptedRecoveryFilePath) : undefined;
    const previouslyAdopted = adoptedName ? session.adoptedRecoveryFileNames.has(adoptedName) : false;
    const existingImportant = session.importantCheckpoints.get(request.revision);
    if (existingImportant && !projectsEqual(existingImportant.project, request.project)) {
      throw new RecoveryServiceError('RECOVERY_CONTEXT_CHANGED', projectRoot, 'An important checkpoint already owns a different snapshot at this revision.');
    }
    this.applyUpdate(session, request);
    const important = request.dirty && (versionChanged || (adoptedName && !previouslyAdopted && session.adoptedRecoveryFileNames.has(adoptedName)));
    if (important) {
      // Retain the exact immutable accepted snapshot, not whichever revision
      // happens to be current when the existing writer acquires its lock.
      session.importantCheckpoints.set(session.revision, { project: session.project, editingContext: session.editingContext });
    }
    if (session.importantCheckpoints.size) {
      void this.flushImportantCheckpoints(projectRoot, session).catch(error => this.onError(this.toRecoveryError(projectRoot, error)));
    }
    return session.updateToken;
  }

  /** IPC acknowledgement of a staging update also settles its queued important
   * checkpoint. The synchronous internal update token is only a staging token. */
  async updateAndCheckpoint(request: AutosaveTrackRequest): Promise<string> {
    const token = this.update(request);
    const root = path.resolve(request.projectRoot);
    const session = this.sessionAt(root);
    if (session) await this.flushImportantCheckpoints(root, session, request.revision);
    return token;
  }

  private async flushImportantCheckpoints(root: string, session: AutosaveSession, throughRevision = Infinity): Promise<void> {
    while ([...session.importantCheckpoints.keys()].some(revision => revision <= throughRevision)) {
      if (this.sessionAt(root) !== session || session.discarding) {
        throw new RecoveryServiceError('RECOVERY_CONTEXT_CHANGED', root, 'Important checkpoint still pending; the Project session changed.');
      }
      await this.tick(root);
    }
  }

  updateShots(request: AutosaveShotUpdateRequest): string {
    const projectRoot = path.resolve(request.projectRoot);
    const session = this.sessionAt(projectRoot);
    const stale = () => new RecoveryServiceError(
      'RECOVERY_CONTEXT_CHANGED', projectRoot, 'The autosave baseline changed; send the current full snapshot.',
    );
    if (!session || session.discarding || session.project.id !== request.projectId ||
        session.openInstanceId !== request.openInstanceId ||
        session.updateToken !== request.baseToken || session.revision !== request.baseRevision ||
        request.revision <= request.baseRevision) {
      throw stale();
    }

    const shots = [...session.project.shots];
    const replaced = new Set<number>();
    for (const edit of request.replacements) {
      const { index } = edit;
      const previous = shots[index];
      if (index === shots.length && request.replacements.length === 1 && 'shot' in edit) {
        shots.push(edit.shot);
        continue;
      }
      if (!previous || replaced.has(index) || previous.id !== ('shot' in edit ? edit.shot.id : edit.shotId)) throw stale();
      replaced.add(index);
      if ('shot' in edit) shots[index] = edit.shot;
      else if ('dialogues' in edit) shots[index] = { ...previous, dialogues: edit.dialogues };
      else {
        let count = 0;
        shots[index] = mapShotOffsets(previous, value => edit.offsets[count++] ?? value);
        if (count !== edit.offsets.length) throw stale();
      }
    }
    const project = tryParseProjectEdit(session.project, {
      ...session.project, ...request.metadata, shots, updatedAt: request.updatedAt,
    });
    if (!project) throw stale();

    const before = session.project;
    const step = request.historyStep;
    this.applyUpdate(session, { ...request, project }, true);
    // Keep the existing immutable objects, not an additional full snapshot per
    // edit. Missing revisions break the history chain, never the current draft.
    const history = session.history;
    if (!step || request.revision !== request.baseRevision + 1) history.clear();
    else if (step.action === 'edit') {
      const end = step.automated && history.beginAutomation(session.updateToken, () => undefined);
      try { history.recordApplied(new ProjectCommand(step.label, before, project, () => undefined)); }
      finally { if (end) end(); }
    } else if (!history.replayAccepted(step.action, before, project)) history.clear();
    return session.updateToken;
  }

  async tick(rawProjectRoot: string): Promise<void> {
    const session = this.sessionAt(path.resolve(rawProjectRoot));
    if (!session || session.discarding) return;
    const projectRoot = session.projectRoot;
    if (!session.releaseLease || (session.dirty && !session.releaseDirtyLease)) syncEditorLeases(session, session.dirty);
    if (!session.importantCheckpoints.size && (!session.dirty || session.revision <= session.lastSavedRevision)) return;
    if (session.inFlight) return session.inFlight;

    const write = this.coordinator
      .runExclusive(session.projectRoot, async () => {
        const current = this.sessionAt(projectRoot);
        if (!current || current.discarding) return;
        const pending = current.importantCheckpoints.entries().next().value;
        if (!pending && (!current.dirty || current.revision <= current.lastSavedRevision)) return;
        const revision = pending ? pending[0] : current.revision;
        // Main validates each update before replacing its immutable Project.
        // A write retains this exact snapshot even while a newer edit arrives.
        const project = pending ? pending[1].project : current.project;
        const editingContext = pending ? pending[1].editingContext : current.editingContext;
        const previousSessionFiles = new Set(current.sessionWrittenFileNames);
        if (typeof this.recoveryService.writeSessionRecovery === 'function') {
          const result = await this.recoveryService.writeSessionRecovery(
            recoveryRoot(current),
            project,
            previousSessionFiles,
            current.recoveryCheckpoint,
            editingContext,
            current.saved.recoveryOnly ? undefined : current.saved.project,
          );
          const latest = this.sessionAt(projectRoot);
          if (!latest) return;
          const writtenFileName = result.candidate?.recoveryFilePath
            ? path.basename(result.candidate.recoveryFilePath)
            : null;
          this.retainHistoricalRecoveryFiles(projectRoot, new Set(result.protectedFileNames ?? []));
          for (const removedName of result.removedFileNames) {
            if (removedName !== writtenFileName) {
              latest.sessionWrittenFileNames.delete(removedName);
            }
          }
          if (writtenFileName) {
            latest.sessionWrittenFileNames.add(writtenFileName);
          }
          latest.recoveryCheckpoint = result.checkpoint;
          if (pending && writtenFileName && latest.revision > revision && hasUnsettledImportantVersion(project, latest.project)) {
            // A rapid Undo/delete can overtake the disk write; this committed
            // version is now historical, not a current-session draft to hide.
            this.retainHistoricalRecoveryFiles(projectRoot, new Set([writtenFileName]));
          }
          if (pending) latest.importantCheckpoints.delete(revision);
          latest.lastSavedRevision = Math.max(
            latest.lastSavedRevision,
            revision,
          );
          if (result.cleanupFailures.length > 0) {
            const summary = result.cleanupFailures
              .map((failure) => `${failure.fileName}: ${failure.message}`)
              .join('; ');
            throw new RecoveryServiceError(
              'RECOVERY_CLEANUP_FAILED',
              projectRoot,
              `New recovery snapshot saved, but failed to rotate superseded session recovery files: ${summary}`,
              {
                cause: result.cleanupFailures[0]?.cause,
                details: summary,
              },
            );
          }
        } else {
          const written = await this.recoveryService.writeRecovery(
            recoveryRoot(current),
            project,
          );
          const latest = this.sessionAt(projectRoot);
          if (!latest) return;
          const writtenFileName = written?.recoveryFilePath
            ? path.basename(written.recoveryFilePath)
            : null;
          for (const oldName of previousSessionFiles) {
            if (oldName !== writtenFileName) {
              latest.sessionWrittenFileNames.delete(oldName);
            }
          }
          if (writtenFileName) {
            latest.sessionWrittenFileNames.add(writtenFileName);
          }
          if (pending && writtenFileName && latest.revision > revision && hasUnsettledImportantVersion(project, latest.project)) {
            this.retainHistoricalRecoveryFiles(projectRoot, new Set([writtenFileName]));
          }
          if (pending) latest.importantCheckpoints.delete(revision);
          latest.lastSavedRevision = Math.max(
            latest.lastSavedRevision,
            revision,
          );
        }
      })
      .finally(() => {
        const current = this.sessionAt(projectRoot);
        if (current?.inFlight === write) current.inFlight = null;
      });
    session.inFlight = write;
    return write;
  }

  async stop(rawProjectRoot: string): Promise<void> {
    const projectRoot = path.resolve(rawProjectRoot);
    const session = this.sessionAt(projectRoot);
    if (!session) return;
    this.clock.clearInterval(session.timer);
    try {
      await this.flushImportantCheckpoints(projectRoot, session);
    } catch (error) {
      session.timer = this.createTimer(projectRoot);
      throw error;
    }
    await session.inFlight?.catch(() => undefined);
    const recoveryCleanup = session.recoveryCleanup;
    if (recoveryCleanup) {
      try {
        await recoveryCleanup;
      } catch (error) {
        session.timer = this.createTimer(projectRoot);
        throw error;
      }
    }
    this.releaseEditor(session);
  }

  private releaseEditor(session: AutosaveSession, allowRollback = true): void {
    const { projectRoot, openInstanceId, saved } = session;
    if (this.sessionAt(projectRoot) !== session) return;
    saved.writeEpoch = (saved.writeEpoch ?? 0) + 1;
    if (allowRollback && openInstanceId !== null) this.stoppedEditor = {
      projectRoot, openInstanceId, saved, openToken: session.openToken, revision: session.revision,
    };
    session.releaseDirtyLease?.();
    session.releaseLease?.();
    session.releaseRecovery?.();
    this.sessions.delete(projectRoot);
    this.onSnapshotChange?.(projectRoot, session.project.id, null, session.revision);
  }

  async discard(
    rawProjectRoot: string,
    expectedProjectId: string,
    options: { retainTracking?: boolean } = {},
  ): Promise<void | (() => void)> {
    const session = this.sessionAt(path.resolve(rawProjectRoot));
    if (!session) return;
    const projectRoot = session.projectRoot;
    if (session.project.id !== expectedProjectId) {
      throw new RecoveryServiceError(
        'RECOVERY_PROJECT_MISMATCH',
        projectRoot,
        'Cannot discard recovery for a different project identity.',
      );
    }

    const approvedRevision = session.revision;
    const approvedInstance = session.openInstanceId;
    await this.flushImportantCheckpoints(projectRoot, session);
    if (session.revision !== approvedRevision || session.openInstanceId !== approvedInstance) throw new RecoveryServiceError('RECOVERY_CONTEXT_CHANGED', projectRoot, 'Project changed while awaiting important checkpoint.');
    session.saved.writeEpoch = (session.saved.writeEpoch ?? 0) + 1;
    session.discarding = true;
    this.clock.clearInterval(session.timer);
    try {
      await session.inFlight?.catch(() => undefined);
      await this.coordinator.runExclusive(session.projectRoot, async () => {
        const sessionOwned = new Set(session.sessionWrittenFileNames);
        if (sessionOwned.size > 0) {
          const protectedNames = await this.recoveryService.cleanupAfterFormalSave(
            recoveryRoot(session),
            expectedProjectId,
            { onlyFileNames: sessionOwned },
          );
          this.retainHistoricalRecoveryFiles(projectRoot, protectedNames ?? new Set());
          const discarded = new Set([...sessionOwned].filter(name => !protectedNames?.has(name)));
          await this.recoveryService.assertDiscarded(
            recoveryRoot(session),
            session.project,
            { onlyFileNames: discarded },
          );
          for (const fileName of sessionOwned) {
            session.sessionWrittenFileNames.delete(fileName);
            if (session.recoveryCheckpoint?.candidateName === fileName) session.recoveryCheckpoint = undefined;
          }
        }
      });
      const finish = () => {
        if (this.sessionAt(projectRoot) !== session ||
            session.openInstanceId !== approvedInstance || session.revision !== approvedRevision) return;
        this.clock.clearInterval(session.timer);
        this.releaseEditor(session, false);
      };
      if (options.retainTracking) {
        // The native guard still has to flush the Renderer and may cancel
        // close. Keep the same tracked owner accepting newer revisions; on
        // cancellation, recovery can be recreated for the live version.
        session.discarding = false;
        if (session.dirty) session.lastSavedRevision = Math.min(session.lastSavedRevision, session.revision - 1);
        session.timer = this.createTimer(projectRoot);
        return finish;
      }
      // Existing explicit switch/discard retains its original session teardown.
      this.releaseEditor(session);
    } catch (error) {
      session.discarding = false;
      session.timer = this.createTimer(projectRoot);
      throw error;
    }
  }

  async stopAll(): Promise<void> {
    const roots = [...this.sessions.keys()];
    await Promise.all(roots.map((root) => this.stop(root)));
    this.stoppedEditor = undefined;
  }

  async waitForIdle(rawProjectRoot: string): Promise<void> {
    const session = this.sessionAt(path.resolve(rawProjectRoot));
    await session?.inFlight;
  }

  trackedProjectCount(): number {
    return this.sessions.size;
  }

  /** Background operations address physical roots, editors can open aliases.
   * Keep the fast lexical snapshot APIs scoped to their original session. */
  editorOwns(rawProjectRoot: string, dirtyOnly = false): boolean {
    const root = path.resolve(rawProjectRoot);
    let physical: string;
    try { physical = realpathSync.native(root); } catch { physical = root; }
    const local = [...this.sessions.values()].some(session => (!dirtyOnly || session.dirty) &&
      path.relative(session.saved.directory?.root ?? session.projectRoot, physical) === '');
    return local || hasEditorLease(physical, dirtyOnly) || (!dirtyOnly && hasEditorLease(physical, true));
  }

  getDirtyProjectSnapshot(): AutosaveTrackRequest | null {
    for (const session of this.sessions.values()) {
      if (!session.dirty) continue;
      return {
        projectRoot: session.projectRoot,
        project: structuredClone(session.project),
        dirty: true,
        revision: session.revision,
        ...(session.openInstanceId === null
          ? {}
          : { openInstanceId: session.openInstanceId }),
      };
    }
    return null;
  }

  /** Main editor commands use the same versioned owner, not a hidden or shadow editor. */
  workerTurn(root: string, owner: EditorSaveOwner, expected: { projectId: string; instanceId: number; revision: number },
    action?: 'undo' | 'redo' | { shotId: string; dialogueId: string; text: string }) {
    const session = this.sessionAt(root);
    if (!session || this.sessions.size !== 1 || session.saved !== owner || session.discarding ||
        session.disconnected || !session.openToken || owner.recoveryOnly || expected.instanceId !== session.openInstanceId ||
        expected.projectId !== session.project.id || expected.revision !== session.revision ||
        !this.paths.same(recoveryRoot(session), realpathSync.native(root))) throw Error('工程版本已变化，请核对。');
    const { history, project: before } = session;
    const replay = typeof action === 'string';
    const label = !replay ? 'Edit dialogue' : action === 'undo' ?
      history.getSnapshot().nextUndoLabel : history.getSnapshot().nextRedoLabel;
    const next = !action ? undefined : action === 'undo' ? history.projectBeforeUndo(1) :
      action === 'redo' ? history.projectAfterRedo() :
        prepareEditorCommit(before, new DialogueService({ ownsValidatedSnapshot: project => project === before })
          .update(before, action));
    const changed = !!next && !sameSerializedValue(next, before);
    if (next && changed) {
      if (!replay && history.getSnapshot().redoCount) throw Error('请先完成历史比较，已保留重做记录。');
      this.applyUpdate(session, { projectRoot: root, project: next, openInstanceId: expected.instanceId,
        revision: expected.revision + 1, dirty: !sameSerializedValue(next, owner.project) }, true);
      if (replay) {
        if (!history.replayAccepted(action, before, next)) history.clear();
      } else {
        const end = history.beginAutomation(session.updateToken, () => undefined);
        try { history.recordApplied(new ProjectCommand('Edit dialogue', before, next, () => undefined)); }
        finally { end(); }
      }
    }
    return { revision: session.revision, dirty: session.dirty, changed, label, updateToken: session.updateToken };
  }

  /** One renderer died. Only offer an unambiguous, already accepted Main
   * session to its replacement. Opening, trial and damaged owners stay guarded. */
  disconnectEditor(): void {
    if (this.sessions.size !== 1) return;
    const session = this.sessions.values().next().value!;
    if (session.openToken && !session.saved.recoveryOnly && !session.discarding &&
        session.openInstanceId !== null) session.disconnected = true;
  }

  reconnectEditor(acceptedToken?: string): import('../../shared/recovery-api').ReconnectedSession | undefined {
    if (this.sessions.size !== 1) return;
    const session = this.sessions.values().next().value!;
    if (!session.disconnected || session.discarding || session.openInstanceId === null ||
        session.saved.revision > session.revision || session.saved.recoveryOnly ||
        !this.paths.same(recoveryRoot(session), realpathSync.native(session.projectRoot))) return;
    this.recoveryService.assertTrialOwner(session.projectRoot);
    // Read-only and retryable until this renderer actually accepts the
    // response. The existing per-update token pins the exact instance/revision.
    if (acceptedToken !== undefined) {
      if (acceptedToken !== session.updateToken) throw Error('原会话已更新，请重新接手。');
      session.disconnected = false;
      return;
    }
    return {
      projectRoot: session.projectRoot, project: session.project, saved: session.saved.project,
      openInstanceId: session.openInstanceId, revision: session.revision, savedRevision: session.saved.revision,
      dirty: session.dirty, updateToken: session.updateToken,
      history: session.history.trialHistory(session.project, session.saved.project),
    };
  }

  /** The native close guard has synchronized the single current editor. Never
   * choose another tracked root when the current instance is ambiguous. */
  getSingleTrackedProjectSnapshot(): AutosaveTrackRequest | null {
    if (this.sessions.size !== 1) return null;
    return this.getProjectSnapshot(this.sessions.keys().next().value!);
  }

  /** Hot observation checks compare only these fields. Never expose the live drawing tree. */
  getProjectSnapshotIdentity(rawProjectRoot: string) {
    const session = this.sessionAt(path.resolve(rawProjectRoot));
    if (!session) return null;
    return {
      project: { id: session.project.id },
      dirty: session.dirty,
      revision: session.revision,
      openInstanceId: session.openInstanceId ?? undefined,
    };
  }

  getProjectSnapshot(
    rawProjectRoot: string,
  ): AutosaveTrackRequest | null {
    const snapshot = this.borrowValidatedSnapshot(rawProjectRoot);
    return snapshot && { ...snapshot, project: structuredClone(snapshot.project) };
  }

  /** Main-only readers. Each edit replaces the validated tree. Never mutate it
   * or hand it out to callers that expect their own editable copy. */
  borrowValidatedSnapshot(rawProjectRoot: string): Readonly<AutosaveTrackRequest> | null {
    const session = this.sessionAt(path.resolve(rawProjectRoot));
    if (!session) return null;
    return {
      projectRoot: session.projectRoot,
      project: session.project,
      dirty: session.dirty,
      revision: session.revision,
      ...(session.openInstanceId === null
        ? {}
        : { openInstanceId: session.openInstanceId }),
    };
  }

  /** Main-only read. Updates replace this validated value, so concurrent part reads
   * can borrow it without cloning all of the project's drawings per request. */
  borrowProjectForCanvas(projectRoot: string): Project | null {
    const session = this.sessionAt(path.resolve(projectRoot));
    return session && !session.discarding ? session.project : null;
  }

  /** Main-only immutable borrow to save the identical already validated payload. */
  borrowTrackedProjectForSave(request: ProjectTrackedSaveRequest): Project | null {
    const session = this.sessionAt(path.resolve(request.projectRoot));
    if (!session || session.discarding || session.project.id !== request.projectId ||
        session.openInstanceId !== request.openInstanceId || session.revision !== request.revision ||
        session.updateToken !== request.updateToken) return null;
    return session.project;
  }

  /** Return the actually rotated token only while the session still matches
   * the exact clean revision that formal save just settled. */
  getSavedUpdateToken(
    request: Pick<ProjectTrackedSaveRequest, 'projectRoot' | 'projectId' | 'openInstanceId' | 'revision'>,
  ): string | undefined {
    const session = this.sessionAt(path.resolve(request.projectRoot));
    if (
      !session ||
      session.discarding ||
      session.dirty ||
      session.project.id !== request.projectId ||
      session.openInstanceId !== request.openInstanceId ||
      session.revision !== request.revision
    ) {
      return undefined;
    }
    return session.updateToken;
  }

  /** The last authoritative disk baseline, never the unsaved edit buffer. */
  getSavedProjectForRoot(rawProjectRoot: string): Project | null {
    const saved = this.borrowSaveOwner(rawProjectRoot);
    return saved && !saved.recoveryOnly ? structuredClone(saved.project) : null;
  }

  /** Main-only. Recovery writes do not advance the formal baseline. */
  borrowSaveOwner(rawProjectRoot: string): EditorSaveOwner | null {
    return this.sessionAt(path.resolve(rawProjectRoot))?.saved ?? null;
  }

  /** Adopt a transaction's verified on-disk result when its save callback
   * did not run. The caller holds the project transaction lock. */
  settleRecoveredFormalSave(rawProjectRoot: string, project: Project, baseRevision: number, openInstanceId: number): boolean {
    const session = this.sessionAt(path.resolve(rawProjectRoot));
    const revision = baseRevision + 1;
    if (!session || session.openInstanceId !== openInstanceId || session.project.id !== project.id ||
      (session.revision !== baseRevision && session.revision !== revision) ||
      (session.revision === revision && !projectsEqual(session.project, project)) ||
      session.saved.revision > revision) return false;
    if (session.saved.revision === revision) return projectsEqual(session.saved.project, project);
    this.markFormalSaved(rawProjectRoot, project, revision);
    return true;
  }

  markFormalSaved(
    rawProjectRoot: string,
    rawProject: Project,
    revision: number,
    owner?: EditorSaveOwner | null,
  ): void {
    const projectRoot = path.resolve(rawProjectRoot);
    const session = this.sessionAt(projectRoot);
    // The disk write may finish between stop and a guarded rollback. Only
    // the original owner can advance that baseline, never a reopened editor.
    const saved = session?.saved ?? (owner && this.stoppedEditor?.projectRoot === projectRoot ? this.stoppedEditor.saved : undefined);
    if (!saved || (owner !== undefined && owner !== saved)) return;
    const project = session?.project === rawProject ? rawProject : ProjectSchema.parse(rawProject);
    if (saved.project.id !== project.id) {
      throw new Error(
        `Formal save project identity mismatch at ${projectRoot}.`,
      );
    }
    if (!Number.isInteger(revision) || revision < 0) {
      throw new Error(
        `Formal save revision must be a non-negative integer at ${projectRoot}.`,
      );
    }
    saved.project = project;
    saved.revision = revision;
    if (!session) return;
    session.issuedRestoreReceipts.clear();
    if (
      revision < session.revision ||
      (revision === session.revision &&
        !projectsEqual(session.project, project))
    ) {
      // An Undo during the write may have returned to the former clean baseline.
      syncEditorLeases(session, true);
      session.lastSavedRevision = Math.max(
        session.lastSavedRevision,
        revision,
      );
      return;
    }
    session.updateToken = randomUUID();
    if (revision !== session.revision) session.history.clear();
    session.project = project;
    syncEditorLeases(session, false);
    session.revision = revision;
    session.lastSavedRevision = Math.max(
      session.lastSavedRevision,
      revision,
    );
  }

  /** Called only after a coordinated transaction has restored its previous disk document. */
  restoreAfterFailedSave(rawRequest: AutosaveTrackRequest, failedProject: Project): void {
    const request = this.parseRequest(rawRequest);
    const session = this.sessionAt(path.resolve(request.projectRoot));
    if (!session || session.project.id !== request.project.id ||
        session.openInstanceId !== (request.openInstanceId ?? null) ||
        session.revision !== request.revision + 1 ||
        !projectsEqual(session.project, failedProject)) {
      throw new Error('The Project changed after the failed save; its autosave snapshot cannot be restored.');
    }
    session.saved.writeEpoch = (session.saved.writeEpoch ?? 0) + 1;
    session.updateToken = randomUUID();
    session.history.clear();
    session.project = request.project;
    session.revision = request.revision;
    syncEditorLeases(session, request.dirty);
    session.editingContext = request.editingContext;
    session.lastSavedRevision = Math.min(
      session.lastSavedRevision, request.dirty ? request.revision - 1 : request.revision,
    );
  }

  private parseRequest(
    rawRequest: AutosaveTrackRequest,
  ): AutosaveTrackRequest {
    return {
      ...rawRequest,
      project: ProjectSchema.parse(rawRequest.project),
    };
  }

  private createTimer(projectRoot: string): IntervalHandle {
    return this.clock.setInterval(() => {
      void this.tick(projectRoot).catch((error: unknown) => {
        this.onError(this.toRecoveryError(projectRoot, error));
      });
    }, AUTOSAVE_INTERVAL_MS);
  }

  private applyUpdate(
    session: AutosaveSession,
    request: AutosaveTrackRequest,
    incremental = false,
  ): void {
    if (session.project.id !== request.project.id) {
      throw new Error(
        `Autosave project identity mismatch at ${session.projectRoot}.`,
      );
    }
    if (request.revision < session.revision) {
      throw new Error(
        `Autosave revision cannot move backwards at ${session.projectRoot}.`,
      );
    }
    if (
      session.openInstanceId !== null &&
      request.openInstanceId !== undefined &&
      session.openInstanceId !== request.openInstanceId
    ) {
      throw new Error(
        `Autosave open Project instance mismatch at ${session.projectRoot}.`,
      );
    }
    const previousInstanceId = session.openInstanceId;
    if (
      session.openInstanceId === null &&
      request.openInstanceId !== undefined
    ) {
      this.stoppedEditor = undefined;
      session.openInstanceId = request.openInstanceId;
    }
    if (
      request.adoptedRecoveryFilePath !== undefined ||
      request.adoptedRecoveryToken !== undefined
    ) {
      this.tryConsumeRestoreReceipt(session, request);
    }
    const wasDirty = session.dirty;
    const sameContent = request.revision === session.revision && projectsEqual(session.project, request.project);
    if (!sameContent && request.revision === session.revision) {
      session.saved.writeEpoch = (session.saved.writeEpoch ?? 0) + 1;
    }
    if (!sameContent || session.openInstanceId !== previousInstanceId) session.updateToken = randomUUID();
    if (!sameContent && !incremental) session.history.clear();
    if (!sameContent) session.project = request.project;
    syncEditorLeases(session, request.dirty);
    session.editingContext = request.editingContext;
    session.revision = request.revision;
    if (!sameContent || session.openInstanceId !== previousInstanceId) {
      this.onSnapshotChange?.(session.projectRoot, session.project.id, session.openInstanceId, session.revision);
    }
    for (const [token, receipt] of session.issuedRestoreReceipts) {
      if (receipt.issuedAtRevision < session.revision) {
        session.issuedRestoreReceipts.delete(token);
      }
    }
    if (
      wasDirty &&
      !request.dirty &&
      projectsEqual(request.project, session.saved.project)
    ) {
      this.scheduleRecoveryCleanup(session);
    }
  }

  private tryConsumeRestoreReceipt(
    session: AutosaveSession,
    request: AutosaveTrackRequest,
  ): void {
    const token = request.adoptedRecoveryToken;
    const rawFilePath = request.adoptedRecoveryFilePath;
    if (!token || !rawFilePath) return;
    const receipt = session.issuedRestoreReceipts.get(token);
    if (!receipt) return;
    const resolvedPath = path.resolve(rawFilePath);
    const sameInstance =
      receipt.openInstanceId === null ||
      (receipt.openInstanceId === session.openInstanceId &&
        (request.openInstanceId === undefined ||
          receipt.openInstanceId === request.openInstanceId));
    const contentMatches =
      projectsEqual(request.project, receipt.restoredProject) ||
      projectsEqual(
        request.project,
        reconcileFlaGraphicLayerOverrides(
          session.project,
          receipt.restoredProject,
        ),
      );
    const valid =
      receipt.projectRoot === session.projectRoot &&
      receipt.projectId === session.project.id &&
      receipt.recoveryFilePath === resolvedPath &&
      this.matchesRestoreOwner(session, resolvedPath) &&
      sameInstance &&
      session.revision === receipt.issuedAtRevision &&
      request.revision > receipt.issuedAtRevision &&
      request.dirty &&
      contentMatches;
    if (!valid) return;
    session.issuedRestoreReceipts.delete(token);
    session.adoptedRecoveryFileNames.add(receipt.fileName);
    session.knownPendingHistoricalFileNames.delete(receipt.fileName);
  }

  /**
   * A history undo can make the live editor exactly match the last formal
   * project save without going through ProjectService.save. In that case only
   * recovery snapshots explicitly written by this session are no longer
   * unsaved work and may be removed before a later A → B → A detection.
   *
   * Historical recovery files from prior sessions (including unreadable or
   * unknown files) are never deleted by undo-to-baseline cleanup.
   */
  private scheduleRecoveryCleanup(session: AutosaveSession): void {
    const previous = session.recoveryCleanup ?? Promise.resolve();
    const cleanup = previous.then(() =>
      this.coordinator.runExclusive(session.projectRoot, async () => {
        const sessionOwned = new Set(session.sessionWrittenFileNames);
        if (sessionOwned.size === 0) return;
        const protectedNames = await this.recoveryService.cleanupAfterFormalSave?.(
          recoveryRoot(session),
          session.saved.project.id,
          { onlyFileNames: sessionOwned },
        );
        this.retainHistoricalRecoveryFiles(session.projectRoot, protectedNames ?? new Set());
        for (const fileName of sessionOwned) {
          session.sessionWrittenFileNames.delete(fileName);
          if (session.recoveryCheckpoint?.candidateName === fileName) session.recoveryCheckpoint = undefined;
        }
      }),
    );
    const tracked = cleanup.finally(() => {
      if (session.recoveryCleanup === tracked) {
        session.recoveryCleanup = null;
      }
    });
    session.recoveryCleanup = tracked;
    void tracked.catch((error: unknown) => {
      this.onError(this.toRecoveryError(session.projectRoot, error));
    });
  }

  private toRecoveryError(
    projectRoot: string,
    error: unknown,
  ): RecoveryError {
    const normalized =
      error instanceof RecoveryServiceError
        ? error
        : new RecoveryServiceError(
            'RECOVERY_WRITE_FAILED',
            projectRoot,
            `Autosave failed for ${projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
    return {
      code: normalized.code,
      message: normalized.message,
      projectRoot: normalized.projectRoot,
      ...(normalized.details ? { details: normalized.details } : {}),
    };
  }
}

function projectsEqual(left: Project, right: Project): boolean {
  return areJsonValuesEqual(left, right);
}
