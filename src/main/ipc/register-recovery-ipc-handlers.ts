import path from 'node:path';
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {
  AutosaveStopRequestSchema,
  AutosaveTrackRequestSchema,
  AutosaveUpdateRequestSchema,
  RecoveryAcknowledgeResponseSchema,
  RecoveryDetectRequestSchema,
  RecoveryDetectResponseSchema,
  RecoveryDiscardResponseSchema,
  RecoveryIgnoreResponseSchema,
  RecoveryRestoreResponseSchema,
  RecoverySelectionRequestSchema,
  type RecoveryError,
  type RecoveryErrorCode,
} from '../../shared/recovery-api';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import { AutosaveService } from '../services/AutosaveService';
import { ProjectOperationCoordinator } from '../services/ProjectOperationCoordinator';
import {
  RecoveryService,
  RecoveryServiceError,
} from '../services/RecoveryService';
import { ProjectService, ProjectServiceError } from '../services/ProjectService';

interface RecoveryIpcHandlerDependencies {
  getMainWindow: () => BrowserWindow | null;
  projectService: ProjectService;
  recoveryService: RecoveryService;
  autosaveService: AutosaveService;
  coordinator?: ProjectOperationCoordinator;
  onProjectContextChanged?: () => void;
}

function assertTrustedSender(
  event: IpcMainInvokeEvent,
  expectedWindow: BrowserWindow | null,
  channel: string,
): void {
  if (!expectedWindow || expectedWindow.isDestroyed()) {
    throw new Error(`IPC ${channel} rejected: target window is unavailable.`);
  }
  if (event.sender.id !== expectedWindow.webContents.id) {
    throw new Error(`IPC ${channel} rejected: untrusted sender.`);
  }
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
  const runExclusive = <T>(
    projectRoot: string,
    operation: () => Promise<T>,
  ): Promise<T> =>
    dependencies.coordinator
      ? dependencies.coordinator.runExclusive(projectRoot, operation)
      : operation();
  ipcMain.handle(
    IPC_CHANNELS.AUTOSAVE_TRACK,
    async (event, rawRequest: unknown) => {
      assertTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.AUTOSAVE_TRACK,
      );
      const request = AutosaveTrackRequestSchema.parse(rawRequest);
      try {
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
        return RecoveryAcknowledgeResponseSchema.parse({ ok: true });
      } catch (error) {
        return RecoveryAcknowledgeResponseSchema.parse({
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

  ipcMain.handle(
    IPC_CHANNELS.AUTOSAVE_UPDATE,
    (event, rawRequest: unknown) => {
      assertTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.AUTOSAVE_UPDATE,
      );
      const request = AutosaveUpdateRequestSchema.parse(rawRequest);
      try {
        dependencies.autosaveService.update(request);
        return RecoveryAcknowledgeResponseSchema.parse({ ok: true });
      } catch (error) {
        return RecoveryAcknowledgeResponseSchema.parse({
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

  ipcMain.handle(
    IPC_CHANNELS.AUTOSAVE_STOP,
    async (event, rawRequest: unknown) => {
      assertTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.AUTOSAVE_STOP,
      );
      const request = AutosaveStopRequestSchema.parse(rawRequest);
      dependencies.onProjectContextChanged?.();
      await dependencies.autosaveService.stop(request.projectRoot);
      return RecoveryAcknowledgeResponseSchema.parse({ ok: true });
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.RECOVERY_DETECT,
    async (event, rawRequest: unknown) => {
      assertTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.RECOVERY_DETECT,
      );
      const request = RecoveryDetectRequestSchema.parse(rawRequest);
      try {
        const document = await dependencies.projectService.open(
          request.projectRoot,
        );
        const candidate = await runExclusive(request.projectRoot, async () => {
          const sessionWritten =
            dependencies.autosaveService.getSessionWrittenRecoveryFileNames?.(
              request.projectRoot,
            );
          const knownPending =
            dependencies.autosaveService.getKnownPendingHistoricalFileNames?.(
              request.projectRoot,
            );
          const hasOptions =
            (sessionWritten && sessionWritten.size > 0) ||
            (knownPending && knownPending.size > 0);
          const found = hasOptions
            ? await dependencies.recoveryService.detectLatest(
                request.projectRoot,
                document.project,
                {
                  ...(sessionWritten && sessionWritten.size > 0
                    ? { excludeFileNames: sessionWritten }
                    : {}),
                  ...(knownPending && knownPending.size > 0
                    ? { knownPendingFileNames: knownPending }
                    : {}),
                },
              )
            : await dependencies.recoveryService.detectLatest(
                request.projectRoot,
                document.project,
              );
          if (found && !found.staleAgainstFormal) {
            dependencies.autosaveService.recordKnownPendingHistoricalFile?.(
              request.projectRoot,
              found.recoveryFilePath,
            );
          }
          return found;
        });
        return RecoveryDetectResponseSchema.parse({ ok: true, candidate });
      } catch (error) {
        return RecoveryDetectResponseSchema.parse({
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

  const loadSelectedRecovery = async (
    rawRequest: unknown,
  ): Promise<{
    request: ReturnType<typeof RecoverySelectionRequestSchema.parse>;
    candidate: Awaited<ReturnType<RecoveryService['restore']>>;
  }> => {
    const request = RecoverySelectionRequestSchema.parse(rawRequest);
    const document = await dependencies.projectService.open(
      request.projectRoot,
    );
    const candidate = await runExclusive(request.projectRoot, () =>
      dependencies.recoveryService.restore(
        request.projectRoot,
        request.recoveryFilePath,
        document.project.id,
      ),
    );
    return { request, candidate };
  };

  ipcMain.handle(
    IPC_CHANNELS.RECOVERY_RESTORE,
    async (event, rawRequest: unknown) => {
      assertTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.RECOVERY_RESTORE,
      );
      let projectRoot = 'unknown.pandastage';
      try {
        const parsed = RecoverySelectionRequestSchema.parse(rawRequest);
        projectRoot = parsed.projectRoot;
        const { candidate } = await loadSelectedRecovery(parsed);
        const adoptionToken =
          dependencies.autosaveService.issueRestoreAdoptionToken?.(
            parsed.projectRoot,
            candidate,
          ) ?? undefined;
        return RecoveryRestoreResponseSchema.parse({
          ok: true,
          candidate,
          ...(adoptionToken ? { adoptionToken } : {}),
        });
      } catch (error) {
        return RecoveryRestoreResponseSchema.parse({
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

  ipcMain.handle(
    IPC_CHANNELS.RECOVERY_IGNORE,
    async (event, rawRequest: unknown) => {
      assertTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.RECOVERY_IGNORE,
      );
      let projectRoot = 'unknown.pandastage';
      try {
        const parsed = RecoverySelectionRequestSchema.parse(rawRequest);
        projectRoot = parsed.projectRoot;
        const trackedSnapshot =
          dependencies.autosaveService.getProjectSnapshot?.(parsed.projectRoot);
        const expectedProjectId = trackedSnapshot
          ? trackedSnapshot.project.id
          : (await dependencies.projectService.open(parsed.projectRoot))
              .project.id;
        await dependencies.recoveryService.ignore(
          parsed.projectRoot,
          parsed.recoveryFilePath,
          expectedProjectId,
        );
        return RecoveryIgnoreResponseSchema.parse({
          ok: true,
          retained: true,
        });
      } catch (error) {
        return RecoveryIgnoreResponseSchema.parse({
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

  ipcMain.handle(
    IPC_CHANNELS.RECOVERY_DISCARD,
    async (event, rawRequest: unknown) => {
      assertTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.RECOVERY_DISCARD,
      );
      let projectRoot = 'unknown.pandastage';
      try {
        const parsed = RecoverySelectionRequestSchema.parse(rawRequest);
        projectRoot = parsed.projectRoot;
        const trackedSnapshot =
          dependencies.autosaveService.getProjectSnapshot?.(parsed.projectRoot);
        const expectedProjectId = trackedSnapshot
          ? trackedSnapshot.project.id
          : (await dependencies.projectService.open(parsed.projectRoot))
              .project.id;
        await runExclusive(parsed.projectRoot, async () => {
          await dependencies.recoveryService.discardCandidate(
            parsed.projectRoot,
            parsed.recoveryFilePath,
            expectedProjectId,
          );
          dependencies.autosaveService.markRecoverySettled?.(
            parsed.projectRoot,
            new Set([path.basename(parsed.recoveryFilePath)]),
          );
        });
        return RecoveryDiscardResponseSchema.parse({
          ok: true,
          discarded: true,
        });
      } catch (error) {
        return RecoveryDiscardResponseSchema.parse({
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
    ipcMain.removeHandler(IPC_CHANNELS.AUTOSAVE_TRACK);
    ipcMain.removeHandler(IPC_CHANNELS.AUTOSAVE_UPDATE);
    ipcMain.removeHandler(IPC_CHANNELS.AUTOSAVE_STOP);
    ipcMain.removeHandler(IPC_CHANNELS.RECOVERY_DETECT);
    ipcMain.removeHandler(IPC_CHANNELS.RECOVERY_RESTORE);
    ipcMain.removeHandler(IPC_CHANNELS.RECOVERY_IGNORE);
    ipcMain.removeHandler(IPC_CHANNELS.RECOVERY_DISCARD);
  };
}
