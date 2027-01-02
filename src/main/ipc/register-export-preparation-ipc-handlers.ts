import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ProjectSchema } from '../../domain/models/project';
import { actorOutput, actorSegment, projectActorDelivery } from '../../shared/actor-delivery';
import type { BrowserWindow } from 'electron';
import type { ReviewTarget } from '../../shared/export-review';
import {
  type ExportPreparationSelectOutputRequest,
  type ExportWorkbenchProbeRequestSchema,
} from '../../shared/export-preparation-types';
import { exportPreparationInvoke } from '../../shared/ipc/invoke/export';
import { type ExportQueue, QueueCommandError } from '../services/ExportQueue';
import type { ExportService } from '../services/ExportService';
import type { IdleRenderService } from '../services/IdleRenderService';
import { ExportPreparationService, type ExportPreparationServiceOptions } from '../services/ExportPreparationService';
import { assertChannelTrustedSender } from './trusted-sender';
import { createIpcRegistrar } from './registration';

interface ExportPreparationIpcDependencies {
  queueReady?: Promise<void>;
  getSeriesDelivery?: () => import('../services/SeriesDeliveryService').SeriesDeliveryService | undefined;
  getMainWindow: () => BrowserWindow | null;
  service: ExportPreparationService;
  resources?: {
    getCurrentProjectSnapshot: ExportPreparationServiceOptions['getCurrentProjectSnapshot'];
    idle: Pick<IdleRenderService, 'command' | 'setForeground'>;
    exporter: Pick<ExportService, 'manageExportCache' | 'setDrawingMode'>;
  };
  arsenalForeground?: {
    getCurrentProjectSnapshot: ExportPreparationServiceOptions['getCurrentProjectSnapshot'];
    setForeground: IdleRenderService['setForeground'];
  };
  queue?: Pick<ExportQueue, 'command' | 'accept' | 'derive'> & Partial<Pick<ExportQueue, 'provenance' | 'submitMany'>>;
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
  ipc.handle(exportPreparationInvoke.resources, async (event, raw: unknown) => {
    const { resources, arsenalForeground } = dependencies;
    const contract = exportPreparationInvoke.resources;
    assertChannelTrustedSender(event, dependencies.getMainWindow(), contract.channel);
    const request = contract.request.parse(raw);
    const error = (problem: 'STALE' | 'BUSY' | 'UNAVAILABLE') => contract.response.parse({ kind: 'error', problem });
    if (!resources && !(request.operation === 'foreground' && arsenalForeground)) return error('UNAVAILABLE');
    try {
      // Like cancellation, this belongs to the frozen job, even after an
      // edit or a project switch. It cannot alter the open project.
      if (request.operation === 'drawing') return resources ? contract.response.parse({
        kind: 'drawing', accepted: resources.exporter.setDrawingMode(request.jobId, request.mode),
      }) : error('UNAVAILABLE');
      const { projectRoot: root, projectId, openInstanceId: instanceId } = request.context;
      const getSnapshot = resources?.getCurrentProjectSnapshot ?? arsenalForeground?.getCurrentProjectSnapshot;
      if (!getSnapshot) return error('UNAVAILABLE');
      const current = getSnapshot(root);
      if (!current || current.project.id !== projectId || current.openInstanceId !== instanceId) return error('STALE');
      // Playback is an advisory hold on the same open instance, not a
      // revision-dependent edit. An edit while playing must not lose the hold.
      if (request.operation === 'foreground') {
        resources?.idle.setForeground({ root, projectId, instanceId }, request.active);
        arsenalForeground?.setForeground({ root, projectId, instanceId }, request.active);
        return contract.response.parse({ kind: 'foreground', accepted: true });
      }
      if (!resources) return error('UNAVAILABLE');
      const { revision } = request.context;
      if (current.revision !== revision) return error('STALE');
      if (request.operation === 'idle') {
        const data = resources.idle.command({ root, projectId, instanceId, revision }, request.action);
        return contract.response.parse({ kind: 'idle', data });
      }
      const data = await resources.exporter.manageExportCache(request.action, root, projectId);
      return data ? contract.response.parse({ kind: 'cache', data }) : error('BUSY');
    } catch { return error('UNAVAILABLE'); }
  });
  ipc.handle(exportPreparationInvoke.seriesDelivery, async (event, raw: unknown) => {
    assertChannelTrustedSender(event, dependencies.getMainWindow(), exportPreparationInvoke.seriesDelivery.channel);
    const contract = exportPreparationInvoke.seriesDelivery;
    try {
      const request = contract.request.parse(raw);
      await dependencies.queueReady;
      assertChannelTrustedSender(event, dependencies.getMainWindow(), contract.channel);
      const service = dependencies.getSeriesDelivery?.();
      if (!service) throw new Error('当前没有系列交付队列。');
      const value = await service.command(request);
      return contract.response.parse({ ok: true, value });
    } catch (error) {
      return contract.response.parse({ ok: false, message: (error instanceof Error ? error.message : String(error)).slice(0, 1200) });
    }
  });

  ipc.handle(exportPreparationInvoke.queue, async (event, raw: unknown) => {
    const contract = exportPreparationInvoke.queue;
    assertChannelTrustedSender(event, dependencies.getMainWindow(), contract.channel);
    const action = contract.request.parse(raw);
    await dependencies.queueReady;
    const window = assertChannelTrustedSender(event, dependencies.getMainWindow(), contract.channel);
    const { queue, service } = dependencies;
    if (!queue) return contract.response.parse({ ok: false, problem: 'QUEUE_UNAVAILABLE' });
    try {
      if (action.kind === 'provenance') {
        if (!queue.provenance) throw new QueueCommandError('QUEUE_UNAVAILABLE');
        return contract.response.parse({ ok: true, data: await queue.provenance(action) });
      }
      if (action.kind === 'derive') {
        const { sourceJobId, target } = action;
        const source = await queue.command({ kind: 'status', jobId: sourceJobId });
        if (!('state' in source) || source.state !== 'completed' || !source.media) throw new QueueCommandError('MASTER_REQUIRED');
        const outputPath = target.kind === 'audit' ? undefined : await dependencies.chooseSideOutput?.(window, source.outputPath, target);
        if (!outputPath && target.kind !== 'audit') return contract.response.parse({ ok: false, problem: 'CANCELLED' });
        const data = await queue.derive({ jobId: randomUUID(), sourceJobId, target, outputPath });
        return contract.response.parse({ ok: true, data });
      }
      if (action.kind === 'actor-retry') {
        if (!queue.submitMany) throw new QueueCommandError('QUEUE_UNAVAILABLE');
        const item = await queue.command({ kind: 'status', jobId: action.jobId });
        if (!('state' in item) || item.snapshotId || !item.actorDelivery || !item.actorProjectRoot || !item.actorOutput ||
            !['failed', 'attention'].includes(item.state)) throw new QueueCommandError('INVALID_STATE');
        const key = (root: string) => process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
        if (key(action.projectRoot) !== key(item.actorProjectRoot)) throw new QueueCommandError('PROJECT_SESSION_CHANGED');
        const current = dependencies.resources?.getCurrentProjectSnapshot(action.projectRoot);
        if (!current || current.project.id !== item.projectId || current.openInstanceId !== action.openInstanceId || current.revision !== action.revision) throw new QueueCommandError('PROJECT_SESSION_CHANGED');
        const { scope } = projectActorDelivery(current.project, item.actorDelivery);
        const result = await queue.submitMany(action.projectRoot, current, [{ jobId: randomUUID(), outputPath: item.outputPath,
          actorDelivery: item.actorDelivery, cameraMode: 'static',
          target: { format: item.format === 'gif' ? 'gif' : 'webm', scope,
            ...(item.format === 'gif' && { gifLoop: item.actorDelivery.gifLoop ?? true }),
            output: actorOutput(item.actorOutput, current.project, item.actorDelivery) } }], undefined, action.dialogueSilence);
        if (!result.deliveries[0]?.ok) throw new QueueCommandError('PREPARATION_FAILED');
        return contract.response.parse({ ok: true, data: result.deliveries[0].data });
      }
      if (action.kind === 'actor-batch') {
        if (!queue.submitMany) throw new QueueCommandError('QUEUE_UNAVAILABLE');
        const formats = action.batch.formats ?? ['webm'] as const;
        const { root, outputPath, snapshot } = await service.consumeActorBatchSelection(action.selectionId, action.revision,
          formats.includes('webm') ? 'webm' : 'gif');
        const base = path.parse(outputPath);
        const requests = ([0, 1] as const).flatMap(index => formats.map(format => {
          const actorDelivery = actorSegment(action.batch, index, format);
          const { scope } = projectActorDelivery(snapshot.project, actorDelivery);
          const { startMs, endMs } = actorDelivery.range;
          return { jobId: randomUUID(), outputPath: path.join(base.dir, base.name + '-' + actorDelivery.layerId.slice(0, 8) + '-' + startMs + '-' + endMs + '.' + format),
            target: { format, scope, ...(format === 'gif' && { gifLoop: actorDelivery.gifLoop ?? true }),
              output: actorOutput(format === 'gif' ? { ...action.output, quality: action.batch.gifQuality ?? 'standard' }
                : action.output, snapshot.project, actorDelivery) },
            actorDelivery, cameraMode: 'static' as const };
        }));
        const result = await queue.submitMany(root, snapshot, requests, undefined, action.dialogueSilence);
        const first = result.deliveries.find(row => row.ok);
        if (!first?.ok || result.deliveries.some(row => !row.ok)) throw new QueueCommandError('COPIES_INCOMPLETE');
        return contract.response.parse({ ok: true, data: first.data });
      }
      if (action.kind === 'accept') {
        const { snapshotId } = action;
        const input = await service.acquireCandidateForExport(snapshotId);
        try {
          const data = await queue.accept(input, action.edition, action.copies, action.portraitProfileId, action.formats, action.purpose);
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
  ipc.handle(exportPreparationInvoke.pinReview, (event, raw: unknown) => {
    const contract = exportPreparationInvoke.pinReview;
    assertChannelTrustedSender(event, dependencies.getMainWindow(), contract.channel);
    return contract.response.parse(dependencies.service.pinReview(contract.request.parse(raw)));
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
      // The wire envelope deliberately keeps project opaque. Reject bad projects
      // before the service can consume the user's one-shot destination selection.
      const project = ProjectSchema.parse(request.project);
      return exportPreparationInvoke.prepare.response.parse(
        await dependencies.service.prepare({ ...request, project }),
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
