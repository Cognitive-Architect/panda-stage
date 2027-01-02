import type { DesktopAutomationResult, DesktopExportCommand } from '../../shared/desktop-automation-api';
import { QueueCommandError, type ExportQueue } from '../services/ExportQueue';

type JobControl = Extract<DesktopExportCommand, { name: 'job.status' | 'job.cancel' }>;
type QueueJob = NonNullable<Awaited<ReturnType<ExportQueue['lookup']>>>;

export function liveJobReceipt(jobType: 'export' | 'observation', result: DesktopAutomationResult,
  owner?: { operationId: string; generation?: string }, concise = false): DesktopAutomationResult {
  if (!result.ok) return result;
  const data = concise ? Object.fromEntries(Object.entries(result.data).filter(([key]) => [
    'jobId', 'projectId', 'instanceId', 'revision', 'nativeJobId', 'status', 'phase', 'cancelling', 'completedFrames',
    'totalFrames', 'durationMs', 'checkpointFailed', 'snapshotAvailable', 'expiresAt', 'startRequested', 'recovery',
    'diagnosticRef', 'resultRef', 'packageRef',
  ].includes(key))) : result.data;
  if (concise && (result.data.outputPath || result.data.packagePath)) data.pathWithheld = true;
  const phase = data.phase ?? (data.queued ? 'queued' : data.status);
  if (owner) return { ok: true, data: { ...data, jobType, phase, operationId: owner.operationId,
    ...(owner.generation && { generation: owner.generation }),
    nextActions: ['production.status'], recovery: 'Check production.status for the original operation. Production controls this export.' } };
  const nextActions = phase === 'prepared' || (phase === 'preparing' && data.startRequested === false && !data.cancelling)
    ? ['export.start', 'job.cancel']
    : data.status === 'failed' && data.snapshotAvailable && result.data.error !== 'PROJECT_SNAPSHOT_CHANGED' ? ['export.start']
    : data.status === 'running' && !data.cancelling && phase !== 'copying' && phase !== 'committing'
      ? ['job.status', 'job.cancel'] : ['job.status'];
  return { ok: true, data: { ...data, jobType, phase, nextActions } };
}

function queueReceipt(item: QueueJob, command: JobControl, cancellation?: 'accepted' | 'finishing'): DesktopAutomationResult {
  const { state, jobId, projectId, revision, reason, completedFrames, totalFrames, queuePaused, storageError } = item;
  const phase = cancellation === 'finishing' && state === 'running' ? 'committing' : queuePaused && state === 'queued' ? 'paused' : item.phase ?? state;
  const settled = state === 'completed' || state === 'cancelled';
  const queueActions = phase === 'paused' ? ['resume']
    : state === 'failed' || state === 'attention' ? (item.snapshotId || item.sourceJobId ? ['retry'] : [])
    : (state === 'running' || state === 'queued') && phase !== 'committing' ? ['pause'] : [];
  const nextActions = ['job.status'];
  if (queueActions.length) nextActions.push('export.queue');
  const noSource = (state === 'attention' || state === 'failed') && !queueActions.length;
  const resubmit = noSource && !item.series;
  const batchId = noSource && item.series?.batchId;
  const retryDelivery = item.series?.redeliveryOf && state === 'attention' && item.hasStarted === false &&
    reason && reason !== 'SUBMIT_AGAIN';
  if (batchId) nextActions.push('series.delivery');
  if (resubmit) nextActions.push('export.enqueue');
  if (!settled && phase !== 'committing') nextActions.push('job.cancel');
  const concise = command.name === 'job.status' && (command.receiptMode === 'brief' || command.receiptMode === 'diagnostic');
  const data = concise ? { jobId, projectId, revision, reason, state, completedFrames, totalFrames, queuePaused, storageError } : item;
  return { ok: true, data: { ...data, jobType: 'queue', status: state, phase, nextActions, queueActions,
    ...(reason === 'VISUAL_ENGINE_CHANGED' && { recovery: 'Keep the frozen submission. Ask the director before export.queue retry with acceptVisualChange: true; the new engine may alter acting, colour or effects.' }),
    ...(resubmit && { recovery: 'Check source and target, then submit export.enqueue with a new jobId.' }),
    ...(batchId && { batchId, recovery: retryDelivery
      ? 'Resolve the preparation failure, then use series.delivery retry-item with the same batchId and jobId.'
      : 'Check the original batch using series.delivery status with this batchId.' }),
    ...(command.name === 'job.cancel' && { accepted: cancellation === 'accepted' }) } };
}

export async function controlQueueJob(worker: Pick<ExportQueue, 'command' | 'lookup'>, item: QueueJob,
  command: JobControl): Promise<DesktopAutomationResult> {
  if (command.name === 'job.status' || item.state === 'completed' || item.state === 'cancelled') return queueReceipt(item, command);
  try {
    const result = await worker.command({ kind: 'cancel', jobId: item.jobId });
    if ('state' in result) {
      return queueReceipt({ ...result, queuePaused: item.queuePaused, storageError: item.storageError }, command,
        result.state === 'cancelled' ? 'accepted' : undefined);
    }
  } catch (error) {
    if (!(error instanceof QueueCommandError) || error.message !== 'FINISHING') throw error;
    // The native worker may already have published. Keep its actual result, even when cancellation lost the race.
    const current = await worker.lookup(item.jobId);
    if (current) return queueReceipt(current, command, 'finishing');
  }
  return { ok: false, code: 'NOT_FOUND', message: 'The queue job is no longer available. Check export.queue.' };
}
