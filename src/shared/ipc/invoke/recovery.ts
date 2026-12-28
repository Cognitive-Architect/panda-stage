import { IPC_CHANNELS } from '../channels';
import {
  AutosaveStopRequestSchema,
  AutosaveShotUpdateRequestSchema,
  AutosaveTrackRequestSchema,
  AutosaveUpdateRequestSchema,
  AutosaveUpdateResponseSchema,
  RecoveryAcknowledgeResponseSchema,
  RecoveryDetectRequestSchema,
  RecoveryDetectResponseSchema,
  RecoveryDiscardResponseSchema,
  RecoveryIgnoreResponseSchema,
  RecoveryRestoreResponseSchema,
  RecoverySelectionRequestSchema,
  RecoveryProtectedCopyRequestSchema,
  RecoveryHistoricalNotesRequestSchema, RecoveryHistoricalNotesResponseSchema,
  RecoveryProtectedCopyResponseSchema,
} from '../../recovery-api';
import type { InvokeContract } from '../invoke-contract';

/**
 * Autosave and crash-recovery contracts.
 *
 * Autosave and recovery intentionally keep separate channels and payloads: the
 * autosave track/update/stop trio answers with the same acknowledge envelope,
 * while detection and restore/ignore answer with their own result unions.
 */
export const recoveryInvoke = {
  autosaveTrack: {
    channel: IPC_CHANNELS.AUTOSAVE_TRACK,
    request: AutosaveTrackRequestSchema,
    response: RecoveryAcknowledgeResponseSchema,
  },
  autosaveUpdate: {
    channel: IPC_CHANNELS.AUTOSAVE_UPDATE,
    request: AutosaveUpdateRequestSchema,
    response: AutosaveUpdateResponseSchema,
  },
  autosaveUpdateShots: {
    channel: IPC_CHANNELS.AUTOSAVE_UPDATE_SHOTS,
    request: AutosaveShotUpdateRequestSchema,
    response: AutosaveUpdateResponseSchema,
  },
  autosaveStop: {
    channel: IPC_CHANNELS.AUTOSAVE_STOP,
    request: AutosaveStopRequestSchema,
    response: RecoveryAcknowledgeResponseSchema,
  },
  detect: {
    channel: IPC_CHANNELS.RECOVERY_DETECT,
    request: RecoveryDetectRequestSchema,
    response: RecoveryDetectResponseSchema,
  },
  restore: {
    channel: IPC_CHANNELS.RECOVERY_RESTORE,
    request: RecoverySelectionRequestSchema,
    response: RecoveryRestoreResponseSchema,
  },
  ignore: {
    channel: IPC_CHANNELS.RECOVERY_IGNORE,
    request: RecoverySelectionRequestSchema,
    response: RecoveryIgnoreResponseSchema,
  },
  historicalNotes: {
    channel: IPC_CHANNELS.RECOVERY_HISTORICAL_NOTES,
    request: RecoveryHistoricalNotesRequestSchema,
    response: RecoveryHistoricalNotesResponseSchema,
  },
  copyProtected: {
    channel: IPC_CHANNELS.RECOVERY_COPY_PROTECTED,
    request: RecoveryProtectedCopyRequestSchema,
    response: RecoveryProtectedCopyResponseSchema,
  },
  discard: {
    channel: IPC_CHANNELS.RECOVERY_DISCARD,
    request: RecoverySelectionRequestSchema,
    response: RecoveryDiscardResponseSchema,
  },
} as const satisfies Record<string, InvokeContract>;
