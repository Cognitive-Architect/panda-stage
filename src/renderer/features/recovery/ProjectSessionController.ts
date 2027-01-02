import { migrateProject, type Project } from '../../../domain';
import { sameSerializedValue } from '../../../shared/json-value-equality';
import type {
  ProjectOperationResponse,
  ProjectSwitchGuardRequest,
  ProjectSwitchGuardResponse,
} from '../../../shared/project-api';
import type { RecentProjectsOpenResponse } from '../../../shared/recent-projects-api';
import type {
  AutosaveTrackRequest, OpenedTrackRequest, TrackResponse,
  RecoveryAcknowledgeResponse,
  RecoveryCandidate,
  RecoveryDetectResponse,
} from '../../../shared/recovery-api';
import {
  EditorProjectStore,
} from '../../stores/EditorProjectStore';

export interface ProjectSessionApi {
  confirmDamaged?(candidate: RecoveryCandidate): Promise<boolean>;
  open(projectRoot: string): Promise<ProjectOperationResponse>;
  openRecent(
    projectRoot: string,
    expectedProjectId: string,
    mode?: 'read-only',
    signal?: AbortSignal,
  ): Promise<RecentProjectsOpenResponse>;
  trackOpened?(request: OpenedTrackRequest): Promise<TrackResponse>;
  track(
    request: AutosaveTrackRequest,
  ): Promise<RecoveryAcknowledgeResponse>;
  stop(projectRoot: string): Promise<RecoveryAcknowledgeResponse>;
  detect(projectRoot: string): Promise<RecoveryDetectResponse>;
  confirmSwitch(
    request: ProjectSwitchGuardRequest,
  ): Promise<ProjectSwitchGuardResponse>;
}

export interface RecentRead {
  signal: AbortSignal;
  finish: () => void;
}

async function readRecent<T>(read: RecentRead | undefined, start: () => Promise<T>): Promise<T> {
  if (!read) return start();
  const cancelled = new ProjectSessionSwitchError('SWITCH_CANCELLED', '已取消打开工程。');
  if (read.signal.aborted) throw cancelled;
  let abort!: () => void;
  const cancellation = new Promise<never>((_, reject) => { abort = () => reject(cancelled); });
  read.signal.addEventListener('abort', abort, { once: true });
  try {
    const result = await Promise.race([start(), cancellation]);
    if (read.signal.aborted) throw cancelled;
    return result;
  } finally {
    read.signal.removeEventListener('abort', abort);
  }
}

export interface AutomationProjectSwitchGuard {
  check: () => void;
  choice?: 'save' | 'discard';
  publishedUpgrade?: { projectRoot: string; sourceVersion: string };
  /** Only for a scoped read of a specific saved target, before any switch. */
  verifyOpened?: (projectRoot: string, project: Project) => void;
}

export interface ProjectSessionSnapshot {
  trackedProjectRoot: string | null;
  upgradeSourceVersion?: string;
  upgradeDestination?: string;
  recoveryCandidate: RecoveryCandidate | null;
  unreadableOnly?: number;
  recoveryOnly?: boolean;
  initialAck?: { openInstanceId: number; updateToken: string };
}

export class ProjectSessionSwitchError extends Error {
  constructor(
    readonly code:
      | 'CURRENT_PROJECT_DIRTY'
      | 'SWITCH_CANCELLED'
      | 'SWITCH_SAVE_FAILED'
      | 'SWITCH_DISCARD_FAILED'
      | 'OPEN_FAILED'
      | 'TRACK_FAILED'
      | 'DETECT_FAILED'
      | 'STOP_FAILED'
      | 'CLOSE_STOP_FAILED'
      | 'ROLLBACK_FAILED',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ProjectSessionSwitchError';
  }
}

/** Defer the switch until the existing upgrade dialog settles. No temporary
 * tracking or discard has happened, so cancel keeps the exact trial alive. */
export class TrialSwitchRequired extends ProjectSessionSwitchError {
  constructor(readonly root: string, readonly projectId: string, readonly check: () => void) {
    super('SWITCH_CANCELLED', '请先决定是否保存试改。');
  }
}

export class ProjectSessionController {
  private snapshot: ProjectSessionSnapshot = {
    trackedProjectRoot: null,
    recoveryCandidate: null,
  };
  private damagedOwner?: OpenedTrackRequest;
  private generation = 0;
  private transferring = false;
  private readonly ignoredRecoveryFiles = new Set<string>();

  constructor(
    private readonly api: ProjectSessionApi,
    private readonly store: EditorProjectStore,
  ) {}

  getSnapshot(): ProjectSessionSnapshot {
    return this.snapshot;
  }

  reconnect(input: import('../../../shared/recovery-api').ReconnectedSession): ProjectSessionSnapshot {
    if (this.generation || this.transferring || this.snapshot.trackedProjectRoot) throw Error('当前会话已变化。');
    this.store.reconnect(input);
    this.snapshot = { trackedProjectRoot: input.projectRoot, recoveryCandidate: null };
    return this.snapshot;
  }

  async switchProject(
    rawProjectRoot: string,
    automation?: AutomationProjectSwitchGuard,
  ): Promise<ProjectSessionSnapshot> {
    return this.switchWith(rawProjectRoot, async (projectRoot) => {
      const response = await this.api.open(projectRoot);
      return response.ok
        ? { ok: true as const, document: response.value }
        : response;
    }, automation);
  }

  async switchRecentProject(
    rawProjectRoot: string,
    expectedProjectId: string,
    automation?: AutomationProjectSwitchGuard,
    read?: RecentRead,
  ): Promise<ProjectSessionSnapshot> {
    if (read?.signal.aborted) throw new ProjectSessionSwitchError('SWITCH_CANCELLED', '已取消打开工程。');
    return this.switchWith(rawProjectRoot, projectRoot => automation?.verifyOpened
      ? this.api.openRecent(projectRoot, expectedProjectId, 'read-only')
      : read ? this.api.openRecent(projectRoot, expectedProjectId, undefined, read.signal)
        : this.api.openRecent(projectRoot, expectedProjectId), automation, expectedProjectId, read);

  }

  private beginRead(): number {
    if (this.transferring) throw new ProjectSessionSwitchError('SWITCH_CANCELLED', '正在切换工程。');
    return ++this.generation;
  }

  private async switchWith(
    rawProjectRoot: string,
    open: (
      projectRoot: string,
    ) => Promise<
      | { ok: true; document: { projectRoot: string; project: Project; openToken?: string; upgradeSourceVersion?: string; upgradeDestination?: string } }
      | { ok: false; error: { message: string } }
    >,
    automation?: AutomationProjectSwitchGuard,
    expectedProjectId?: string,
    read?: RecentRead,
  ): Promise<ProjectSessionSnapshot> {
    this.store.assertProjectOperationIdle();
    automation?.check();
    const generation = this.beginRead();
    const requestedRoot = rawProjectRoot.trim();
    const currentEditor = this.store.getSnapshot();
    const originalInstance = this.store.getProjectInstanceId();
    let currentForRollback = currentEditor;
    const checkCurrent = () => {
      automation?.check();
      if (this.generation !== generation || originalInstance !== this.store.getProjectInstanceId() ||
          this.store.getSnapshot() !== currentForRollback) {
        throw new ProjectSessionSwitchError('SWITCH_CANCELLED', '工程或编辑内容已变化，请重新打开。');
      }
    };
    if (
      currentEditor && !automation?.verifyOpened &&
      this.sameRoot(currentEditor.projectRoot, requestedRoot)
    ) {
      const detected = await readRecent(read, () => this.api.detect(currentEditor.projectRoot));
      read?.finish();
      checkCurrent();
      if (!detected.ok) {
        throw new ProjectSessionSwitchError(
          'DETECT_FAILED',
          detected.error.message,
        );
      }
      this.snapshot = {
        ...this.snapshot,
        trackedProjectRoot: currentEditor.projectRoot,
        unreadableOnly: detected.unreadableOnly,
        recoveryCandidate: this.visibleRecoveryCandidate(
          detected.candidate,
        ),
      };
      return this.snapshot;
    }

    let temporaryProjectRoot: string | null = null;
    let temporaryTracked = false;
    let registration: OpenedTrackRequest | undefined;
    let oldStopAttempted = false;
    let discardedCurrentSession = false;
    let ownsTransfer = false;
    try {
      let opened = await readRecent(read, () => open(requestedRoot));
      read?.finish();
      checkCurrent();
      let recoveryOnly = false;
      if (!opened.ok && !automation && this.api.confirmDamaged && this.api.trackOpened) {
        const response = await this.api.detect(requestedRoot).catch(() => null);
        checkCurrent();
        const candidate = response?.ok && response.candidate;
        if (candidate && candidate.damagedOpenToken && candidate.projectRoot === requestedRoot &&
            (!expectedProjectId || expectedProjectId === candidate.projectId)) {
          if (!await this.api.confirmDamaged(candidate))
            throw new ProjectSessionSwitchError('SWITCH_CANCELLED', '已保留恢复稿。');
          recoveryOnly = true;
          opened = { ok: true, document: { projectRoot: requestedRoot, project: candidate.project, openToken: candidate.damagedOpenToken } };
        }
      }
      checkCurrent();
      if (!opened.ok) {
        throw new ProjectSessionSwitchError(
          'OPEN_FAILED',
          opened.error.message,
          { cause: opened.error },
        );
      }
      // Validate the opened project document against the current formal schema.
      const openToken = opened.document.openToken;
      const preparedProject = openToken && this.api.trackOpened
        ? opened.document.project : migrateProject(opened.document.project);
      automation?.verifyOpened?.(opened.document.projectRoot, preparedProject);
      if (
        currentEditor &&
        this.sameRoot(
          currentEditor.projectRoot,
          opened.document.projectRoot,
        )
      ) {
        const detected = await this.api.detect(
          currentEditor.projectRoot,
        );
        checkCurrent();
        if (!detected.ok) {
          throw new ProjectSessionSwitchError(
            'DETECT_FAILED',
            detected.error.message,
          );
        }
        this.snapshot = {
          ...this.snapshot,
          trackedProjectRoot: currentEditor.projectRoot,
          unreadableOnly: detected.unreadableOnly,
          recoveryCandidate: this.visibleRecoveryCandidate(
            detected.candidate,
          ),
        };
        return this.snapshot;
      }

      if (!automation && currentEditor?.dirty && this.snapshot.upgradeSourceVersion)
        throw new TrialSwitchRequired(opened.document.projectRoot, preparedProject.id, checkCurrent);

      // Out-of-order reads can be abandoned. Once ownership starts moving,
      // keep stop/rollback exclusive so a late cleanup never stops a new owner.
      this.transferring = ownsTransfer = true;
      temporaryProjectRoot = opened.document.projectRoot;
      let initialAck: ProjectSessionSnapshot['initialAck'];
      let candidate: RecoveryCandidate | null;
      let unreadableOnly: number | undefined;
      if (openToken && this.api.trackOpened) {
        const openInstanceId = this.store.nextOpenInstance();
        registration = { projectRoot: temporaryProjectRoot, projectId: preparedProject.id, openInstanceId, openToken };
        temporaryTracked = true;
        const result = await this.api.trackOpened(registration);
        if (!result.ok) throw new ProjectSessionSwitchError('TRACK_FAILED', result.error.message);
        if (result.opened?.openInstanceId !== openInstanceId) {
          throw new ProjectSessionSwitchError('TRACK_FAILED', '打开回执不匹配。');
        }
        initialAck = { openInstanceId, updateToken: result.opened.updateToken };
        candidate = result.opened.candidate;
        unreadableOnly = result.opened.unreadableOnly;
      } else {
        temporaryTracked = true;
        const tracked = await this.api.track({
          projectRoot: temporaryProjectRoot, project: preparedProject, dirty: false, revision: 0,
        });
        if (!tracked.ok) throw new ProjectSessionSwitchError('TRACK_FAILED', tracked.error.message);
        const detected = await this.api.detect(temporaryProjectRoot);
        if (!detected.ok) throw new ProjectSessionSwitchError('DETECT_FAILED', detected.error.message);
        candidate = detected.candidate;
        unreadableOnly = detected.unreadableOnly;
      }

      checkCurrent();
      const published = automation?.publishedUpgrade;
      if (published && (!currentEditor || !this.snapshot.upgradeSourceVersion ||
          published.sourceVersion !== this.snapshot.upgradeSourceVersion ||
          published.projectRoot !== temporaryProjectRoot || opened.document.upgradeSourceVersion ||
          !sameSerializedValue(currentEditor.project, preparedProject)))
        throw new ProjectSessionSwitchError('SWITCH_CANCELLED', '升级期间版本已变化，原编辑已保留。');
      if (currentEditor?.dirty && !published) {
        if (automation && !automation.choice) {
          throw new ProjectSessionSwitchError('CURRENT_PROJECT_DIRTY', 'Project has unsaved changes.');
        }
        const guarded = await this.api.confirmSwitch({
          ...currentEditor,
          dirty: true,
          ...(automation?.choice ? { choice: automation.choice } : {}),
        });
        if (originalInstance !== this.store.getProjectInstanceId()) {
          throw new ProjectSessionSwitchError('SWITCH_CANCELLED', 'The open project changed during the switch.');
        }
        if (guarded.outcome === 'saved' || guarded.outcome === 'saved-cancelled') {
          const result = this.store.markSaved(currentEditor.project, currentEditor.revision);
          currentForRollback = this.store.getSnapshot();
          if (result === 'stale') throw new ProjectSessionSwitchError('SWITCH_CANCELLED', 'New edits arrived during save.');
        }
        if (guarded.outcome === 'cancelled' || guarded.outcome === 'saved-cancelled') {
          throw new ProjectSessionSwitchError(
            'SWITCH_CANCELLED',
            'Project switch was cancelled.',
          );
        }
        if (guarded.outcome === 'save-failed') {
          throw new ProjectSessionSwitchError(
            'SWITCH_SAVE_FAILED',
            'The current project could not be saved, so the switch was cancelled.',
          );
        }
        if (guarded.outcome === 'discard-failed') {
          throw new ProjectSessionSwitchError(
            'SWITCH_DISCARD_FAILED',
            'The current project recovery state could not be discarded, so the switch was cancelled.',
          );
        }
        if (guarded.outcome === 'discarded') {
          discardedCurrentSession = true;
        }
      }

      checkCurrent();
      const oldProjectRoot = this.snapshot.trackedProjectRoot;
      if (oldProjectRoot) {
        oldStopAttempted = true;
        const stopped = await this.api.stop(oldProjectRoot);
        if (!stopped.ok) {
          throw new ProjectSessionSwitchError(
            'STOP_FAILED',
            stopped.error.message,
          );
        }
      }

      checkCurrent();
      if (published && currentEditor) this.store.open(temporaryProjectRoot, preparedProject, currentEditor);
      else if (recoveryOnly) this.store.open(temporaryProjectRoot, preparedProject, undefined, true);
      else this.store.open(temporaryProjectRoot, preparedProject);
      this.damagedOwner = recoveryOnly ? registration : undefined;
      this.snapshot = {
        trackedProjectRoot: temporaryProjectRoot,
        ...(recoveryOnly && { recoveryOnly }),
        ...(opened.document.upgradeDestination && { upgradeDestination: opened.document.upgradeDestination }),
        ...(opened.document.upgradeSourceVersion && { upgradeSourceVersion: opened.document.upgradeSourceVersion }),
        recoveryCandidate: this.visibleRecoveryCandidate(candidate),
        ...(unreadableOnly && { unreadableOnly }),
        ...(initialAck && { initialAck }),
      };
      temporaryTracked = false;
      return this.snapshot;
    } catch (error) {
      const rollbackFailures: string[] = [];
      // Reattach the original owner before stop can replace its rollback slot.
      if (
        (oldStopAttempted || discardedCurrentSession) &&
        currentForRollback
      ) {
        try {
          const rollbackInstanceId = this.store.getProjectInstanceId();
          const latest = this.store.getSnapshot();
          const restored = await this.reattach({
            ...(latest?.projectRoot === currentForRollback.projectRoot ? latest : currentForRollback),
            ...(rollbackInstanceId === null
              ? {}
              : { openInstanceId: rollbackInstanceId }),
          });
          if (!restored.ok) {
            rollbackFailures.push(restored.error.message);
          }
        } catch (rollbackError) {
          rollbackFailures.push(
            rollbackError instanceof Error
              ? rollbackError.message
              : String(rollbackError),
          );
        }
      }
      if (temporaryTracked && temporaryProjectRoot) {
        try {
          if (registration) this.store.abandonOpenInstance(registration.openInstanceId);
          const rollback = registration
            ? await this.api.trackOpened!({ ...registration, cancel: true })
            : await this.api.stop(temporaryProjectRoot);
          if (!rollback.ok) {
            rollbackFailures.push(rollback.error.message);
          }
        } catch (rollbackError) {
          rollbackFailures.push(
            rollbackError instanceof Error
              ? rollbackError.message
              : String(rollbackError),
          );
        }
      }
      if (rollbackFailures.length > 0) {
        throw new ProjectSessionSwitchError(
          'ROLLBACK_FAILED',
          `Project switch failed and rollback was incomplete: ${rollbackFailures.join('; ')}`,
          { cause: error },
        );
      }
      throw error;
    } finally {
      if (ownsTransfer) this.transferring = false;
    }
  }

  /**
   * Closes the currently tracked project without closing the window.
   *
   * This is an additive lifecycle method: it does not change `switchProject`,
   * `switchRecentProject`, or `dispose`. It performs exactly one Main Process
   * call — the existing `autosave.stop` — which clears the autosave timer and
   * drains the in-flight write. It deliberately never asks the Main Process to
   * discard, so the recovery file that autosave already produced stays on disk
   * and can surface as a recovery candidate the next time the project opens.
   *
   * Saving is the caller's decision: the shell saves before calling this when
   * the user picks "save and close", and skips saving when the user picks
   * "close without saving".
   */
  async closeProject(check?: () => void): Promise<ProjectSessionSnapshot> {
    this.store.assertProjectOperationIdle();
    check?.();
    this.beginRead();
    this.transferring = true;
    try {
      return await this.closeTracked(check);
    } finally {
      this.transferring = false;
    }
  }

  private reattach(snapshot: AutosaveTrackRequest): Promise<RecoveryAcknowledgeResponse> {
    const owner = this.damagedOwner;
    if (!owner) return this.api.track(snapshot);
    if (!snapshot.dirty || snapshot.projectRoot !== owner.projectRoot ||
        snapshot.openInstanceId !== owner.openInstanceId || snapshot.project.id !== owner.projectId)
      throw new ProjectSessionSwitchError('ROLLBACK_FAILED', '恢复会话已变化。');
    return this.api.trackOpened!({ ...owner, resume: {
      project: snapshot.project, dirty: true, revision: snapshot.revision,
    } });
  }

  private async closeTracked(check?: () => void): Promise<ProjectSessionSnapshot> {
    const before = this.store.getSnapshot();
    const trackedProjectRoot = this.snapshot.trackedProjectRoot;
    if (trackedProjectRoot) {
      const stopped = await this.api.stop(trackedProjectRoot);
      if (!stopped.ok) {
        // Keep the session intact so the user can retry or keep editing.
        throw new ProjectSessionSwitchError(
          'CLOSE_STOP_FAILED',
          stopped.error.message,
        );
      }
      {
        try {
          check?.();
          if (before !== this.store.getSnapshot()) throw new ProjectSessionSwitchError('SWITCH_CANCELLED', '关闭期间有新修改。');
        } catch (error) {
          const snapshot = this.store.getSnapshot();
          const openInstanceId = this.store.getProjectInstanceId();
          if (snapshot && snapshot.projectRoot === trackedProjectRoot && openInstanceId !== null) {
            const restored = await this.reattach({ ...snapshot, openInstanceId });
            if (!restored.ok) throw new ProjectSessionSwitchError('ROLLBACK_FAILED', restored.error.message, { cause: error });
          }
          throw error;
        }
      }
    }
    this.damagedOwner = undefined;
    this.store.clear();
    this.snapshot = {
      trackedProjectRoot: null,
      recoveryCandidate: null,
    };
    return this.snapshot;
  }

  clearRecoveryCandidate(ignored = false): ProjectSessionSnapshot {
    if (ignored && this.snapshot.recoveryCandidate) {
      this.ignoredRecoveryFiles.add(
        this.recoveryKey(this.snapshot.recoveryCandidate),
      );
    }
    this.snapshot = {
      ...this.snapshot,
      recoveryCandidate: null,
    };
    return this.snapshot;
  }

  async redetectRecovery(): Promise<RecoveryDetectResponse> {
    const currentRoot =
      this.snapshot.trackedProjectRoot ??
      this.store.getSnapshot()?.projectRoot ??
      null;
    if (!currentRoot) {
      return { ok: true, candidate: null };
    }
    const expectedInstanceId = this.store.getProjectInstanceId();
    const detected = await this.api.detect(currentRoot);
    if (
      this.snapshot.trackedProjectRoot !== currentRoot ||
      this.store.getProjectInstanceId() !== expectedInstanceId
    ) {
      return detected;
    }
    if (!detected.ok) return detected;
    if (detected.candidate) {
      this.ignoredRecoveryFiles.delete(this.recoveryKey(detected.candidate));
    }
    this.snapshot = {
      ...this.snapshot,
      recoveryCandidate: detected.candidate,
      unreadableOnly: detected.unreadableOnly,
    };
    return detected;
  }

  async dispose(): Promise<void> {
    this.store.assertProjectOperationIdle();
    if (!this.snapshot.trackedProjectRoot) return;
    await this.api.stop(this.snapshot.trackedProjectRoot);
  }

  private sameRoot(left: string, right: string): boolean {
    const normalize = (value: string) =>
      value.trim().replaceAll('/', '\\').replace(/\\+$/u, '').toLowerCase();
    return normalize(left) === normalize(right);
  }

  private visibleRecoveryCandidate(
    candidate: RecoveryCandidate | null,
  ): RecoveryCandidate | null {
    if (!candidate) return null;
    return this.ignoredRecoveryFiles.has(this.recoveryKey(candidate))
      ? null
      : candidate;
  }

  private recoveryKey(candidate: RecoveryCandidate): string {
    return `${candidate.projectRoot}\u0000${candidate.recoveryFilePath}`;
  }
}
