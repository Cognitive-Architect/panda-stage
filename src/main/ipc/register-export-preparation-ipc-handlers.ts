import {
  type BrowserWindow,
} from 'electron';
import {
  type ExportPreparationSelectOutputRequest,
  type ExportWorkbenchProbeRequestSchema,
} from '../../shared/export-preparation-types';
import { exportPreparationInvoke } from '../../shared/ipc/invoke/export';
import { ExportPreparationService } from '../services/ExportPreparationService';
import { assertChannelTrustedSender } from './trusted-sender';
import { createIpcRegistrar } from './registration';

interface ExportPreparationIpcDependencies {
  getMainWindow: () => BrowserWindow | null;
  service: ExportPreparationService;
  probeOutput?: (request: ReturnType<typeof ExportWorkbenchProbeRequestSchema.parse>) => Promise<void>;
  confirmReplaceOutput?: (window: BrowserWindow, canonicalPath: string) => Promise<boolean>;
  selectOutputPath: (
    window: BrowserWindow,
    request: ExportPreparationSelectOutputRequest,
  ) => Promise<string | null>;
}

export function registerExportPreparationIpcHandlers(
  dependencies: ExportPreparationIpcDependencies,
): () => void {
  const ipc = createIpcRegistrar();
  ipc.handle(exportPreparationInvoke.probe, async (event, rawRequest: unknown) => {
    assertChannelTrustedSender(event, dependencies.getMainWindow(), exportPreparationInvoke.probe.channel);
    const request = exportPreparationInvoke.probe.request.parse(rawRequest);
    try {
      if (!dependencies.probeOutput) throw new Error('当前环境无法核对编码能力。');
      await dependencies.probeOutput(request);
      return exportPreparationInvoke.probe.response.parse({ ok: true });
    } catch (error) {
      const problem = error instanceof Error ? error.message.slice(0, 500) : '无法核对编码能力。';
      return exportPreparationInvoke.probe.response.parse({ ok: false, problem });
    }
  });

  ipc.handle(
    exportPreparationInvoke.selectOutput,
    async (event, rawRequest: unknown) => {
      const window = assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        exportPreparationInvoke.selectOutput.channel,
      );
      const request =
        exportPreparationInvoke.selectOutput.request.parse(rawRequest);
      const selectedPath = await dependencies.selectOutputPath(window, request);
      return exportPreparationInvoke.selectOutput.response.parse(
        await dependencies.service.selectOutput(request, selectedPath, dependencies.confirmReplaceOutput
          ? canonicalPath => dependencies.confirmReplaceOutput!(window, canonicalPath)
          : undefined),
      );
    },
  );

  ipc.handle(
    exportPreparationInvoke.prepare,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        exportPreparationInvoke.prepare.channel,
      );
      const request = exportPreparationInvoke.prepare.request.parse(rawRequest);
      return exportPreparationInvoke.prepare.response.parse(
        await dependencies.service.prepare(request),
      );
    },
  );

  ipc.handle(
    exportPreparationInvoke.cancel,
    (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        exportPreparationInvoke.cancel.channel,
      );
      const request = exportPreparationInvoke.cancel.request.parse(rawRequest);
      return exportPreparationInvoke.cancel.response.parse({
        accepted: dependencies.service.cancel(request.attemptId),
      });
    },
  );

  ipc.handle(
    exportPreparationInvoke.discard,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        exportPreparationInvoke.discard.channel,
      );
      const request = exportPreparationInvoke.discard.request.parse(rawRequest);
      return exportPreparationInvoke.discard.response.parse({
        discarded: await dependencies.service.discard(
          request.selectionId,
          request.snapshotId,
        ),
      });
    },
  );

  ipc.handle(
    exportPreparationInvoke.getSnapshotRetryStatus,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        exportPreparationInvoke.getSnapshotRetryStatus.channel,
      );
      const request =
        exportPreparationInvoke.getSnapshotRetryStatus.request.parse(rawRequest);
      return exportPreparationInvoke.getSnapshotRetryStatus.response.parse(
        await dependencies.service.getSnapshotRetryStatus(request.snapshotId),
      );
    },
  );

  return () => {
    ipc.dispose();
  };
}
