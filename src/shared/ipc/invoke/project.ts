import { z } from 'zod';
import { DesktopAutomationResultSchema } from '../../desktop-automation-api';
import { WorkbenchPerformanceRequestSchema } from '../../desktop-automation-series-api';
import { SeriesBatchActionSchema, SeriesBatchResponseSchema } from '../../series-production-api';
import { IPC_CHANNELS } from '../channels';
import {
  ProjectChooseDirectoryRequestSchema,
  ProjectChooseDirectoryResponseSchema,
  ProjectCreateAtRequestSchema,
  ProjectCreateRequestSchema,
  ProjectOpenFolderRequestSchema,
  ProjectOpenFolderResponseSchema,
  ProjectOpenRequestSchema,
  ProjectInspectTemplateRequestSchema,
  ProjectInspectTemplateResponseSchema,
  ProjectOperationResponseSchema,
  ProjectSaveCopyRequestSchema,
  ProjectSaveInvokeRequestSchema,
  ProjectSaveInvokeResponseSchema,
  ProjectSaveTemplateRequestSchema,
  ProjectSwitchGuardRequestSchema,
  ProjectSwitchGuardResponseSchema,
} from '../../project-api';
import type { InvokeContract } from '../invoke-contract';

/**
 * Project lifecycle contracts. Every one of these is a plain
 * `request -> response` invoke on the trusted main window; the structured
 * `ok:false` results stay inside the response schemas and are never converted
 * to transport errors here.
 */
export const projectInvoke = {
  chooseDirectory: {
    channel: IPC_CHANNELS.PROJECT_CHOOSE_DIRECTORY,
    request: ProjectChooseDirectoryRequestSchema,
    response: ProjectChooseDirectoryResponseSchema,
  },
  openFolder: {
    channel: IPC_CHANNELS.PROJECT_OPEN_FOLDER,
    request: ProjectOpenFolderRequestSchema,
    response: ProjectOpenFolderResponseSchema,
  },
  confirmSwitch: {
    channel: IPC_CHANNELS.PROJECT_CONFIRM_SWITCH,
    request: ProjectSwitchGuardRequestSchema,
    response: ProjectSwitchGuardResponseSchema,
  },
  create: {
    channel: IPC_CHANNELS.PROJECT_CREATE,
    request: ProjectCreateRequestSchema,
    response: ProjectOperationResponseSchema,
  },
  createAt: {
    channel: IPC_CHANNELS.PROJECT_CREATE_AT,
    request: ProjectCreateAtRequestSchema,
    response: ProjectOperationResponseSchema,
  },
  open: {
    channel: IPC_CHANNELS.PROJECT_OPEN,
    request: ProjectOpenRequestSchema,
    response: ProjectOperationResponseSchema,
  },
  save: {
    channel: IPC_CHANNELS.PROJECT_SAVE,
    request: ProjectSaveInvokeRequestSchema,
    response: ProjectSaveInvokeResponseSchema,
  },
  saveTemplate: {
    channel: IPC_CHANNELS.PROJECT_SAVE_TEMPLATE,
    request: ProjectSaveTemplateRequestSchema,
    response: ProjectOperationResponseSchema,
  },
  saveCopy: {
    channel: IPC_CHANNELS.PROJECT_SAVE_COPY,
    request: ProjectSaveCopyRequestSchema,
    response: ProjectOperationResponseSchema,
  },
  cancelUpgrade: { channel: IPC_CHANNELS.PROJECT_CANCEL_UPGRADE, request: z.strictObject({ operationId: z.uuid() }), response: z.strictObject({ accepted: z.boolean() }) },
  seriesPerformance: { channel: IPC_CHANNELS.PROJECT_SERIES_PERFORMANCE, request: WorkbenchPerformanceRequestSchema, response: DesktopAutomationResultSchema },
  seriesProduction: { channel: IPC_CHANNELS.PROJECT_SERIES_PRODUCTION, request: SeriesBatchActionSchema, response: SeriesBatchResponseSchema },
  inspectTemplate: {
    channel: IPC_CHANNELS.PROJECT_INSPECT_TEMPLATE,
    request: ProjectInspectTemplateRequestSchema,
    response: ProjectInspectTemplateResponseSchema,
  },
} as const satisfies Record<string, InvokeContract>;
