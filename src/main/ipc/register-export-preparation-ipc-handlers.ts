import {
  type BrowserWindow,
} from 'electron';
import {
  ExportPreparationCancelRequestSchema,
  ExportPreparationCancelResponseSchema,
  ExportPreparationDiscardRequestSchema,
  ExportPreparationDiscardResponseSchema,
  ExportPreparationRequestSchema,
  ExportPreparationResponseSchema,
  ExportPreparationSelectOutputRequestSchema,
  ExportPreparationSelectOutputResponseSchema,
  ExportPreparationSnapshotStatusRequestSchema,
  ExportPreparationSnapshotStatusResponseSchema,
  type ExportPreparationSelectOutputRequest,
} from '../../shared/export-preparation-types';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import { ExportPreparationService } from '../services/ExportPreparationService';
import { assertChannelTrustedSender } from './trusted-sender';
import { createIpcRegistrar } from './registration';

interface ExportPreparationIpcDependencies {
  getMainWindow: () => BrowserWindow | null;
  service: ExportPreparationService;
  selectOutputPath: (
    window: BrowserWindow,
    request: ExportPreparationSelectOutputRequest,
  ) => Promise<string | null>;
}

export function registerExportPreparationIpcHandlers(
  dependencies: ExportPreparationIpcDependencies,
): () => void {
  const ipc = createIpcRegistrar();

  ipc.handle(
    IPC_CHANNELS.EXPORT_PREPARATION_SELECT_OUTPUT,
    async (event, rawRequest: unknown) => {
      const window = assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.EXPORT_PREPARATION_SELECT_OUTPUT,
      );
      const request =
        ExportPreparationSelectOutputRequestSchema.parse(rawRequest);
      const selectedPath = await dependencies.selectOutputPath(window, request);
      return ExportPreparationSelectOutputResponseSchema.parse(
        await dependencies.service.selectOutput(request, selectedPath),
      );
    },
  );

  ipc.handle(
    IPC_CHANNELS.EXPORT_PREPARATION_START,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.EXPORT_PREPARATION_START,
      );
      const request = ExportPreparationRequestSchema.parse(rawRequest);
      return ExportPreparationResponseSchema.parse(
        await dependencies.service.prepare(request),
      );
    },
  );

  ipc.handle(
    IPC_CHANNELS.EXPORT_PREPARATION_CANCEL,
    (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.EXPORT_PREPARATION_CANCEL,
      );
      const request = ExportPreparationCancelRequestSchema.parse(rawRequest);
      return ExportPreparationCancelResponseSchema.parse({
        accepted: dependencies.service.cancel(request.attemptId),
      });
    },
  );

  ipc.handle(
    IPC_CHANNELS.EXPORT_PREPARATION_DISCARD,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.EXPORT_PREPARATION_DISCARD,
      );
      const request = ExportPreparationDiscardRequestSchema.parse(rawRequest);
      return ExportPreparationDiscardResponseSchema.parse({
        discarded: await dependencies.service.discard(
          request.selectionId,
          request.snapshotId,
        ),
      });
    },
  );

  ipc.handle(
    IPC_CHANNELS.EXPORT_PREPARATION_SNAPSHOT_STATUS,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.EXPORT_PREPARATION_SNAPSHOT_STATUS,
      );
      const request =
        ExportPreparationSnapshotStatusRequestSchema.parse(rawRequest);
      return ExportPreparationSnapshotStatusResponseSchema.parse(
        await dependencies.service.getSnapshotRetryStatus(request.snapshotId),
      );
    },
  );

  return () => {
    ipc.dispose();
  };
}
