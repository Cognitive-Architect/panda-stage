import { randomUUID } from 'node:crypto';
import type { BrowserWindow } from 'electron';
import type { ReviewTarget } from '../../shared/export-review';
import {
  type ExportPreparationSelectOutputRequest,
  type ExportWorkbenchProbeRequestSchema,
} from '../../shared/export-preparation-types';
import { exportPreparationInvoke } from '../../shared/ipc/invoke/export';
import { type ExportQueue, QueueCommandError } from '../services/ExportQueue';
import { ExportPreparationService } from '../services/ExportPreparationService';
import { assertChannelTrustedSender } from './trusted-sender';
import { createIpcRegistrar } from './registration';

interface ExportPreparationIpcDependencies {
  getMainWindow: () => BrowserWindow | null;
  service: ExportPreparationService;
  queue?: Pick<ExportQueue, 'command' | 'accept' | 'derive'>;
  chooseSideOutput?: (window: BrowserWindow, source: string, target: ReviewTarget) => Promise<string | undefined>;
  reveal?: (output: string) => void;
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
  ipc.handle(exportPreparationInvoke.queue, async (event, raw: unknown) => {
    const { queue, service } = dependencies;
    const contract = exportPreparationInvoke.queue;
    const window = assertChannelTrustedSender(event, dependencies.getMainWindow(), contract.channel);
    const action = contract.request.parse(raw);
    if (!queue) return contract.response.parse({ ok: false, problem: 'QUEUE_UNAVAILABLE' });
    try {
      if (action.kind === 'derive') {
        const { sourceJobId, target } = action;
        const source = await queue.command({ kind: 'status', jobId: sourceJobId });
        if (!('state' in source) || source.state !== 'completed' || !source.media) throw new QueueCommandError('MASTER_REQUIRED');
        const outputPath = target.kind === 'audit' ? undefined : await dependencies.chooseSideOutput?.(window, source.outputPath, target);
        if (!outputPath && target.kind !== 'audit') return contract.response.parse({ ok: false, problem: 'CANCELLED' });
        const data = await queue.derive({ jobId: randomUUID(), sourceJobId, target, outputPath });
        return contract.response.parse({ ok: true, data });
      }
      if (action.kind === 'accept') {
        const { snapshotId } = action;
        const input = await service.acquireCandidateForExport(snapshotId);
        try {
          const data = await queue.accept(input, action.edition, action.copies);
          return contract.response.parse({ ok: true, data });
        } finally {
          await service.finalizeCandidateExport(snapshotId).catch(() => {
            console.warn('Could not release the original export preflight after queue handoff.');
          });
        }
      }
      if (action.kind === 'reveal') {
        const data = await queue.command({ kind: 'status', jobId: action.jobId });
        if (!('state' in data) || data.state !== 'completed' || !dependencies.reveal) throw new QueueCommandError('NOT_SETTLED');
        dependencies.reveal(data.outputPath);
        return contract.response.parse({ ok: true, data });
      }
      return contract.response.parse({ ok: true, data: await queue.command(action) });
    } catch (error) {
      const problem = error instanceof QueueCommandError ? error.message : error instanceof Error &&
        /^(OUTPUT_TARGET_CHANGED|PROJECT_SNAPSHOT_CHANGED|PROJECT_SESSION_CHANGED|FROZEN_MEDIA_CHANGED)$/u.test(error.message)
        ? error.message : 'QUEUE_COMMAND_FAILED';
      return contract.response.parse({ ok: false, problem });
    }
  });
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
