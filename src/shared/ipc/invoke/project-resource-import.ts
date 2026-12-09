import { IPC_CHANNELS } from '../channels';
import {
  ProjectResourceImportApplyRequestSchema,
  ProjectResourceImportApplyResponseSchema,
  ProjectResourceImportChooseRequestSchema,
  ProjectResourceImportChooseResponseSchema,
  ProjectResourceImportPreviewRequestSchema,
  ProjectResourceImportPreviewResponseSchema,
} from '../../project-resource-import-api';
import type { InvokeContract } from '../invoke-contract';

/**
 * Cross-project resource import contracts. Preview stays read-only and apply
 * stays a real transaction; only the transport association is shared.
 */
export const projectResourceImportInvoke = {
  chooseSource: {
    channel: IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_CHOOSE,
    request: ProjectResourceImportChooseRequestSchema,
    response: ProjectResourceImportChooseResponseSchema,
  },
  preview: {
    channel: IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_PREVIEW,
    request: ProjectResourceImportPreviewRequestSchema,
    response: ProjectResourceImportPreviewResponseSchema,
  },
  apply: {
    channel: IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_APPLY,
    request: ProjectResourceImportApplyRequestSchema,
    response: ProjectResourceImportApplyResponseSchema,
  },
} as const satisfies Record<string, InvokeContract>;
