import { SeriesDeliveryActionSchema } from '../../series-delivery-api';
import { SeriesDeliveryResponseSchema } from '../../series-delivery-response';
import { ExportResourceRequestSchema, ExportResourceResponseSchema } from '../../export-resources';
import { QueueControlSchema, QueueResponseSchema } from '../../export-queue';
import { IPC_CHANNELS } from '../channels';
import {
  ExportCancelRequestSchema,
  ExportCancelResponseSchema,
  ExportRevealOutputRequestSchema,
  ExportRevealOutputResponseSchema,
  ExportStartFormalRequestSchema,
  ExportStartResponseSchema,
} from '../../export-types';
import {
  ReviewPinRequest, ReviewPinResponse,
  ExportWorkbenchProbeRequestSchema,
  ExportWorkbenchProbeResponseSchema,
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
} from '../../export-preparation-types';
import type { InvokeContract } from '../invoke-contract';

/**
 * Export job and export-preparation contracts.
 *
 * `prepare` keeps its extra nested `ProjectSchema` checks in the preload
 * adapter (a request-side re-check and a `PREPARATION_READY` candidate check);
 * only the channel/request/response association is shared here.
 */
export const exportInvoke = {
  startFormal: {
    channel: IPC_CHANNELS.EXPORT_START_FORMAL,
    request: ExportStartFormalRequestSchema,
    response: ExportStartResponseSchema,
  },
  cancelJob: {
    channel: IPC_CHANNELS.EXPORT_CANCEL_JOB,
    request: ExportCancelRequestSchema,
    response: ExportCancelResponseSchema,
  },
  revealOutput: {
    channel: IPC_CHANNELS.EXPORT_REVEAL_OUTPUT,
    request: ExportRevealOutputRequestSchema,
    response: ExportRevealOutputResponseSchema,
  },
} as const satisfies Record<string, InvokeContract>;

export const exportPreparationInvoke = {
  resources: {
    channel: IPC_CHANNELS.EXPORT_RESOURCE_CONTROL, request: ExportResourceRequestSchema, response: ExportResourceResponseSchema,
  },
  seriesDelivery: { channel: IPC_CHANNELS.EXPORT_SERIES_DELIVERY, request: SeriesDeliveryActionSchema, response: SeriesDeliveryResponseSchema },
  queue: { channel: IPC_CHANNELS.EXPORT_QUEUE_CONTROL, request: QueueControlSchema, response: QueueResponseSchema },
  pinReview: { channel: IPC_CHANNELS.EXPORT_REVIEW_PIN, request: ReviewPinRequest, response: ReviewPinResponse },
  probe: {
    channel: IPC_CHANNELS.EXPORT_PREPARATION_PROBE,
    request: ExportWorkbenchProbeRequestSchema,
    response: ExportWorkbenchProbeResponseSchema,
  },
  selectOutput: {
    channel: IPC_CHANNELS.EXPORT_PREPARATION_SELECT_OUTPUT,
    request: ExportPreparationSelectOutputRequestSchema,
    response: ExportPreparationSelectOutputResponseSchema,
  },
  prepare: {
    channel: IPC_CHANNELS.EXPORT_PREPARATION_START,
    request: ExportPreparationRequestSchema,
    response: ExportPreparationResponseSchema,
  },
  cancel: {
    channel: IPC_CHANNELS.EXPORT_PREPARATION_CANCEL,
    request: ExportPreparationCancelRequestSchema,
    response: ExportPreparationCancelResponseSchema,
  },
  getSnapshotRetryStatus: {
    channel: IPC_CHANNELS.EXPORT_PREPARATION_SNAPSHOT_STATUS,
    request: ExportPreparationSnapshotStatusRequestSchema,
    response: ExportPreparationSnapshotStatusResponseSchema,
  },
  discard: {
    channel: IPC_CHANNELS.EXPORT_PREPARATION_DISCARD,
    request: ExportPreparationDiscardRequestSchema,
    response: ExportPreparationDiscardResponseSchema,
  },
} as const satisfies Record<string, InvokeContract>;
