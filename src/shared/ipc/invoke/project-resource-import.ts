import { ResourceLibraryNativeRequestSchema, ResourceLibraryNativeResponseSchema } from '../../resource-library-api';
import {
  ExternalAppearanceApplyRequestSchema, ExternalAppearanceApplyResponseSchema,
  ExternalAppearanceImageRequestSchema, ExternalAppearancePlanRequestSchema, ExternalAppearancePlanResponseSchema,
} from '../../character-appearance-api';
import { AssetCanvasImageReadResponseSchema } from '../../asset-canvas-image-api';
import { IPC_CHANNELS } from '../channels';
import {
  ProjectResourceImportApplyRequestSchema,
  ProjectResourceImportApplyResponseSchema,
  ProjectResourceImportChooseRequestSchema,
  ProjectResourceImportChooseResponseSchema,
  ProjectResourceImportPreviewRequestSchema,
  ProjectResourceImportPreviewResponseSchema,
  ProjectResourceImportVisualRequestSchema,
  ProjectResourceImportVisualResponseSchema,
} from '../../project-resource-import-api';
import type { InvokeContract } from '../invoke-contract';

/**
 * Cross-project resource import contracts. Preview stays read-only and apply
 * stays a real transaction; only the transport association is shared.
 */
export const projectResourceImportInvoke = {
  library: { channel: IPC_CHANNELS.RESOURCE_LIBRARY_NATIVE, request: ResourceLibraryNativeRequestSchema,
    response: ResourceLibraryNativeResponseSchema },
  chooseSource: {
    channel: IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_CHOOSE,
    request: ProjectResourceImportChooseRequestSchema,
    response: ProjectResourceImportChooseResponseSchema,
  },
  readVisual: {
    channel: IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_VISUAL,
    request: ProjectResourceImportVisualRequestSchema,
    response: ProjectResourceImportVisualResponseSchema,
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
  readAppearance: {
    channel: IPC_CHANNELS.EXTERNAL_APPEARANCE_READ,
    request: ExternalAppearanceImageRequestSchema, response: AssetCanvasImageReadResponseSchema,
  },
  planAppearance: {
    channel: IPC_CHANNELS.EXTERNAL_APPEARANCE_PLAN,
    request: ExternalAppearancePlanRequestSchema, response: ExternalAppearancePlanResponseSchema,
  },
  applyAppearance: {
    channel: IPC_CHANNELS.EXTERNAL_APPEARANCE_APPLY,
    request: ExternalAppearanceApplyRequestSchema, response: ExternalAppearanceApplyResponseSchema,
  },
} as const satisfies Record<string, InvokeContract>;
