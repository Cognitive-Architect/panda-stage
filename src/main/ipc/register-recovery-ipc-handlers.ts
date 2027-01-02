import { randomUUID } from 'node:crypto';
import { pinOwnedDirectory } from '../services/owned-directory';
import { sameSerializedValue } from '../../shared/json-value-equality';
import path from 'node:path';
import { type BrowserWindow } from 'electron';
import {
  type RecoveryError,
  type RecoveryErrorCode,
} from '../../shared/recovery-api';
import { recoveryInvoke } from '../../shared/ipc/invoke/recovery';
import { AutosaveService } from '../services/AutosaveService';
import { ProjectOperationCoordinator } from '../services/ProjectOperationCoordinator';
import {
  RecoveryService,
  RecoveryServiceError,
} from '../services/RecoveryService';
import { HistoricalAssetError, ProjectService, ProjectServiceError, ProtectedCopyOutcomeUnknownError } from '../services/ProjectService';
import { assertChannelTrustedSender } from './trusted-sender';
import { createIpcRegistrar } from './registration';

interface RecoveryIpcHandlerDependencies {
  getMainWindow: () => BrowserWindow | null;
  knownProjectId?: (root: string) => Promise<string | undefined>;
  projectService: ProjectService;
  recoveryService: RecoveryService;
  autosaveService: AutosaveService;
  coordinator?: ProjectOperationCoordinator;
  onProjectContextChanged?: () => void;
}

function recoveryError(
  error: unknown,
  projectRoot: string,
  fallbackCode: RecoveryErrorCode,
): RecoveryError {
  if (error instanceof ProjectServiceError) {
    return {
      code: 'RECOVERY_FORMAL_PROJECT_FAILED',
      message: error.message,
      projectRoot: error.projectRoot || projectRoot,
      details: `${error.code}: ${error.message}`,
    };
  }
  const normalized =
    error instanceof RecoveryServiceError
      ? error
      : new RecoveryServiceError(
          fallbackCode,
          projectRoot,
          `Recovery operation failed for ${projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
  return {
    code: normalized.code,
    message: normalized.message,
    projectRoot: normalized.projectRoot,
    ...(normalized.details ? { details: normalized.details } : {}),
  };
}

export function registerRecoveryIpcHandlers(
  dependencies: RecoveryIpcHandlerDependencies,
): () => void {
  const ipc = createIpcRegistrar();
  const readFormal = async (root: string) => {
    const document = await dependencies.projectService.openReadOnly(root);
    dependencies.recoveryService.assertTrialOwner?.(root, document.upgradeSourceVersion);
    return document;
  };
  let damaged: { token: string; candidate: NonNullable<Awaited<ReturnType<RecoveryService['detectDamaged']>>>; check: () => void } | undefined;
  const readDamaged = async (root: string, error: unknown) => {
    if (!(error instanceof ProjectServiceError) || error.code !== 'INVALID_JSON' ||
        dependencies.autosaveService.getProjectSnapshotIdentity?.(root)) throw error;
    const id = await dependencies.knownProjectId?.(root);
    if (!id) throw error;
    const candidate = await dependencies.recoveryService.detectDamaged(root, id).catch(() => null);
    if (!candidate) throw error;
    return candidate;
  };
  const runExclusive = <T>(
    projectRoot: string,
    operation: () => Promise<T>,
  ): Promise<T> =>
    dependencies.coordinator
      ? dependencies.coordinator.runExclusive(projectRoot, operation)
      : operation();

  ipc.handle(
    recoveryInvoke.autosaveTrack,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        recoveryInvoke.autosaveTrack.channel,
      );
      const request = recoveryInvoke.autosaveTrack.request.parse(rawRequest);
      if ('reconnect' in request) {
        return recoveryInvoke.autosaveTrack.response.parse({
          ok: true, reconnected: dependencies.autosaveService.reconnectEditor(request.acceptedToken),
        });
      }
      try {
        if ('openToken' in request) {
          return await runExclusive(request.projectRoot, async () => {
            if (request.resume) {
              dependencies.autosaveService.resumeDamaged(request);
              dependencies.onProjectContextChanged?.();
              return recoveryInvoke.autosaveTrack.response.parse({ ok: true });
            }
            if (request.cancel) {
              dependencies.autosaveService.cancelOpened(request);
              return recoveryInvoke.autosaveTrack.response.parse({ ok: true });
            }
            if (damaged && request.openToken === damaged.token) {
              const { candidate, check } = damaged;
              damaged = undefined;
              check();
              const root = request.projectRoot;
              if (candidate.projectRoot !== root || candidate.projectId !== request.projectId)
                throw Error('恢复目标不匹配。');
              const fresh = await readFormal(root).then(() => null, error => readDamaged(root, error));
              check();
              if (!fresh || !sameSerializedValue(candidate, fresh)) throw Error('恢复文件已变化，请重新检测。');
              const updateToken = dependencies.autosaveService.trackOpened(root, candidate.project, request.openInstanceId, request.openToken, true);
              dependencies.onProjectContextChanged?.();
              return recoveryInvoke.autosaveTrack.response.parse({ ok: true, opened: {
                candidate: null, updateToken, openInstanceId: request.openInstanceId,
              } });
            }
            const { project, check } = dependencies.projectService.claimOpened(request);
            let unreadableOnly = 0;
            const candidate = await dependencies.recoveryService.detectOpened(request.projectRoot, project, {
              onUnreadableOnly: count => { unreadableOnly = count; },
            });
            check();
            dependencies.onProjectContextChanged?.();
            const updateToken = dependencies.autosaveService.trackOpened(request.projectRoot, project, request.openInstanceId, request.openToken);
            if (candidate && !candidate.staleAgainstFormal) {
              dependencies.autosaveService.recordKnownPendingHistoricalFile(request.projectRoot, candidate.recoveryFilePath);
            }
            return recoveryInvoke.autosaveTrack.response.parse({ ok: true, opened: {
              candidate, updateToken, openInstanceId: request.openInstanceId, ...(unreadableOnly && { unreadableOnly }),
            } });
          });
        }
        const document = await dependencies.projectService.open(
          request.projectRoot,
        );
        if (document.project.id !== request.project.id) {
          throw new RecoveryServiceError(
            'RECOVERY_PROJECT_MISMATCH',
            request.projectRoot,
            `Cannot track autosave at ${request.projectRoot}: existing project ID ${document.project.id} does not match incoming project ID ${request.project.id}.`,
          );
        }
        dependencies.autosaveService.track(request);
        dependencies.onProjectContextChanged?.();
        return recoveryInvoke.autosaveTrack.response.parse({ ok: true });
      } catch (error) {
        return recoveryInvoke.autosaveTrack.response.parse({
          ok: false,
          error: recoveryError(
            error,
            request.projectRoot,
            'RECOVERY_WRITE_FAILED',
          ),
        });
      }
    },
  );

  ipc.handle(
    recoveryInvoke.autosaveUpdate,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        recoveryInvoke.autosaveUpdate.channel,
      );
      const request = recoveryInvoke.autosaveUpdate.request.parse(rawRequest);
      try {
        const updateToken = dependencies.autosaveService.updateAndCheckpoint
          ? await dependencies.autosaveService.updateAndCheckpoint(request)
          : dependencies.autosaveService.update(request);
        return recoveryInvoke.autosaveUpdate.response.parse({ ok: true, updateToken });
      } catch (error) {
        return recoveryInvoke.autosaveUpdate.response.parse({
          ok: false,
          error: recoveryError(
            error,
            request.projectRoot,
            'RECOVERY_WRITE_FAILED',
          ),
        });
      }
    },
  );

  ipc.handle(
    recoveryInvoke.autosaveUpdateShots,
    (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        recoveryInvoke.autosaveUpdateShots.channel,
      );
      // Avoid compiling a parser on the first incremental edit in each process.
      const request = recoveryInvoke.autosaveUpdateShots.request.parse(rawRequest, { jitless: true });
      try {
        const updateToken = dependencies.autosaveService.updateShots(request);
        return recoveryInvoke.autosaveUpdateShots.response.parse({ ok: true, updateToken });
      } catch (error) {
        return recoveryInvoke.autosaveUpdateShots.response.parse({
          ok: false,
          error: recoveryError(error, request.projectRoot, 'RECOVERY_WRITE_FAILED'),
        });
      }
    },
  );

  ipc.handle(
    recoveryInvoke.autosaveStop,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        recoveryInvoke.autosaveStop.channel,
      );
      const request = recoveryInvoke.autosaveStop.request.parse(rawRequest);
      dependencies.onProjectContextChanged?.();
      await dependencies.autosaveService.stop(request.projectRoot);
      return recoveryInvoke.autosaveStop.response.parse({ ok: true });
    },
  );

  ipc.handle(recoveryInvoke.historicalNotes, async (event, rawRequest: unknown) => {
    assertChannelTrustedSender(event, dependencies.getMainWindow(), recoveryInvoke.historicalNotes.channel);
    const request = recoveryInvoke.historicalNotes.request.parse(rawRequest);
    try {
      const notes = await runExclusive(request.projectRoot, async () => {
        if (dependencies.autosaveService.getSessionWrittenRecoveryFileNames(request.projectRoot).has(path.basename(request.recoveryFilePath))) {
          throw new RecoveryServiceError('RECOVERY_CONTEXT_CHANGED', request.projectRoot, 'Active session snapshot cannot be selected as historical recovery.');
        }
        const { project } = await dependencies.projectService.openReadOnly(request.projectRoot);
        return dependencies.recoveryService.readHistoricalNotes(request, project);
      });
      return recoveryInvoke.historicalNotes.response.parse({ ok: true, notes });
    } catch (error) {
      return recoveryInvoke.historicalNotes.response.parse({ ok: false, error: recoveryError(error, request.projectRoot, 'RECOVERY_READ_FAILED') });
    }
  });

  ipc.handle(recoveryInvoke.copyProtected, async (event, rawRequest: unknown) => {
    assertChannelTrustedSender(event, dependencies.getMainWindow(), recoveryInvoke.copyProtected.channel);
    const request = recoveryInvoke.copyProtected.request.parse(rawRequest);
    try {
      const value = await dependencies.projectService.copyProtectedRecovery(request, async formal => {
        if (request.action === 'copy' && dependencies.autosaveService.getSessionWrittenRecoveryFileNames(request.projectRoot)
          .has(path.basename(request.recoveryFilePath))) {
          throw new RecoveryServiceError('RECOVERY_CONTEXT_CHANGED', request.projectRoot, 'Active session snapshot cannot be copied as historical recovery.');
        }
        return dependencies.recoveryService.readProtectedCopy(request, formal);
      });
      return recoveryInvoke.copyProtected.response.parse({ ok: true, value });
    } catch (error) {
      const problem = recoveryError(error, request.projectRoot, 'RECOVERY_READ_FAILED');
      if (error instanceof HistoricalAssetError) {
        const file = path.win32.basename(error.relativePath);
        const hint = {
          missing: `找不到可用的旧素材“${file}”。请从备份中找回当时的文件。`,
          changed: `“${file}”与旧稿里的文件内容不同。请找回原文件，保留现用素材。`,
          unverified: `旧稿没有记录“${file}”的校验信息，无法确认原文件。请核对当时的工程备份。`,
        }[error.reason];
        problem.message = request.action === 'inspect' ? `原副本未通过核对。${hint}` : hint;
        problem.details = error.message;
      }
      return recoveryInvoke.copyProtected.response.parse({ ok: false, error: problem,
        ...(error instanceof ProtectedCopyOutcomeUnknownError && { outcomeUnknown: true }) });
    }
  });

  ipc.handle(
    recoveryInvoke.detect,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        recoveryInvoke.detect.channel,
      );
      const request = recoveryInvoke.detect.request.parse(rawRequest);
      try {
        const document = await readFormal(request.projectRoot).catch(async error => {
          if (!(error instanceof ProjectServiceError) || error.code !== 'INVALID_JSON') throw error;
          const check = pinOwnedDirectory(request.projectRoot);
          const candidate = await readDamaged(request.projectRoot, error);
          check();
          const token = randomUUID();
          damaged = { token, candidate, check };
          return { recovery: { ...candidate, damagedOpenToken: token } };
        });
        if ('recovery' in document)
          return recoveryInvoke.detect.response.parse({ ok: true, candidate: document.recovery });
        let unreadableOnly = 0;
        const candidate = await runExclusive(request.projectRoot, async () => {
          const sessionWritten =
            dependencies.autosaveService.getSessionWrittenRecoveryFileNames?.(
              request.projectRoot,
            );
          const knownPending =
            dependencies.autosaveService.getKnownPendingHistoricalFileNames?.(
              request.projectRoot,
            );
          const found = await dependencies.recoveryService.detectLatest(
            request.projectRoot, document.project, {
              ...(sessionWritten?.size ? { excludeFileNames: sessionWritten } : {}),
              ...(knownPending?.size ? { knownPendingFileNames: knownPending } : {}),
              onUnreadableOnly: count => { unreadableOnly = count; },
            },
          );
          if (found && !found.staleAgainstFormal) {
            dependencies.autosaveService.recordKnownPendingHistoricalFile?.(
              request.projectRoot,
              found.recoveryFilePath,
            );
          }
          return found;
        });
        return recoveryInvoke.detect.response.parse({ ok: true, candidate, ...(unreadableOnly && { unreadableOnly }) });
      } catch (error) {
        return recoveryInvoke.detect.response.parse({
          ok: false,
          error: recoveryError(
            error,
            request.projectRoot,
            'RECOVERY_READ_FAILED',
          ),
        });
      }
    },
  );

  ipc.handle(
    recoveryInvoke.restore,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        recoveryInvoke.restore.channel,
      );
      let projectRoot = 'unknown.pandastage';
      try {
        const parsed = recoveryInvoke.restore.request.parse(rawRequest);
        projectRoot = parsed.projectRoot;
        const document = await readFormal(
          parsed.projectRoot,
        );
        const candidate = await runExclusive(parsed.projectRoot, () =>
          dependencies.recoveryService.restore(
            parsed.projectRoot,
            parsed.recoveryFilePath,
            document.project.id,
          ),
        );
        const adoptionToken =
          dependencies.autosaveService.issueRestoreAdoptionToken?.(
            parsed.projectRoot,
            candidate,
          ) ?? undefined;
        return recoveryInvoke.restore.response.parse({
          ok: true,
          candidate,
          ...(adoptionToken ? { adoptionToken } : {}),
        });
      } catch (error) {
        return recoveryInvoke.restore.response.parse({
          ok: false,
          error: recoveryError(
            error,
            projectRoot,
            'RECOVERY_READ_FAILED',
          ),
        });
      }
    },
  );

  ipc.handle(
    recoveryInvoke.ignore,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        recoveryInvoke.ignore.channel,
      );
      let projectRoot = 'unknown.pandastage';
      try {
        const parsed = recoveryInvoke.ignore.request.parse(rawRequest);
        projectRoot = parsed.projectRoot;
        const trackedSnapshot =
          dependencies.autosaveService.getProjectSnapshot?.(parsed.projectRoot);
        const expectedProjectId = trackedSnapshot
          ? trackedSnapshot.project.id
          : (await readFormal(parsed.projectRoot))
              .project.id;
        await dependencies.recoveryService.ignore(
          parsed.projectRoot,
          parsed.recoveryFilePath,
          expectedProjectId,
        );
        return recoveryInvoke.ignore.response.parse({
          ok: true,
          retained: true,
        });
      } catch (error) {
        return recoveryInvoke.ignore.response.parse({
          ok: false,
          error: recoveryError(
            error,
            projectRoot,
            'RECOVERY_READ_FAILED',
          ),
        });
      }
    },
  );

  ipc.handle(
    recoveryInvoke.discard,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        recoveryInvoke.discard.channel,
      );
      let projectRoot = 'unknown.pandastage';
      try {
        const parsed = recoveryInvoke.discard.request.parse(rawRequest);
        projectRoot = parsed.projectRoot;
        const trackedSnapshot =
          dependencies.autosaveService.getProjectSnapshot?.(parsed.projectRoot);
        const expectedProjectId = trackedSnapshot
          ? trackedSnapshot.project.id
          : (await readFormal(parsed.projectRoot))
              .project.id;
        const receipt = await runExclusive(parsed.projectRoot, async () => {
          if (dependencies.autosaveService.getSessionWrittenRecoveryFileNames?.(parsed.projectRoot)?.has(path.basename(parsed.recoveryFilePath))) {
            throw new Error('The current session recovery is not an expired historical snapshot.');
          }
          const removed = await dependencies.recoveryService.discardCandidateWithReceipt(
            parsed.projectRoot,
            parsed.recoveryFilePath,
            expectedProjectId,
          );
          dependencies.autosaveService.markRecoverySettled?.(
            parsed.projectRoot,
            new Set([path.basename(parsed.recoveryFilePath)]),
          );
          return removed;
        });
        return recoveryInvoke.discard.response.parse({
          ok: true,
          discarded: true,
          ...receipt,
        });
      } catch (error) {
        return recoveryInvoke.discard.response.parse({
          ok: false,
          error: recoveryError(
            error,
            projectRoot,
            'RECOVERY_CLEANUP_FAILED',
          ),
        });
      }
    },
  );

  return () => {
    ipc.dispose();
  };
}
