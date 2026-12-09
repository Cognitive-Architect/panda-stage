import {
  type BrowserWindow,
} from 'electron';
import { IPC_CHANNELS } from '../../shared/ipc/channels';
import {
  ProjectResourceImportApplyRequestSchema,
  ProjectResourceImportApplyResponseSchema,
  ProjectResourceImportChooseRequestSchema,
  ProjectResourceImportChooseResponseSchema,
  ProjectResourceImportPreviewRequestSchema,
  ProjectResourceImportPreviewResponseSchema,
  type ProjectResourceImportError,
} from '../../shared/project-resource-import-api';
import {
  ProjectResourceImportService,
  ProjectResourceImportServiceError,
} from '../services/ProjectResourceImportService';
import { assertChannelTrustedSender } from './trusted-sender';
import { createIpcRegistrar } from './registration';

export interface ProjectResourceImportIpcHandlerDependencies {
  getMainWindow: () => BrowserWindow | null;
  projectResourceImportService: ProjectResourceImportService;
  selectSourceProjectDirectory: (
    window: BrowserWindow,
  ) => Promise<string | null>;
}

function toImportError(
  error: unknown,
  projectRoot: string,
): ProjectResourceImportError {
  const normalized =
    error instanceof ProjectResourceImportServiceError
      ? error
      : new ProjectResourceImportServiceError(
          'PROJECT_RESOURCE_OPERATION_FAILED',
          projectRoot,
          `跨项目导入失败：${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
  return {
    code: normalized.code,
    message: normalized.message,
    projectRoot: normalized.projectRoot,
    ...(normalized.currentProject
      ? { currentProject: normalized.currentProject }
      : {}),
    ...(normalized.currentRevision !== undefined
      ? { currentRevision: normalized.currentRevision }
      : {}),
    ...(normalized.residualPaths.length > 0
      ? { residualPaths: [...normalized.residualPaths] }
      : {}),
  };
}

export function registerProjectResourceImportIpcHandlers(
  dependencies: ProjectResourceImportIpcHandlerDependencies,
): () => void {
  const ipc = createIpcRegistrar();

  ipc.handle(
    IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_CHOOSE,
    async (event, rawRequest: unknown) => {
      const window = assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_CHOOSE,
      );
      const request = ProjectResourceImportChooseRequestSchema.parse(rawRequest);
      try {
        const sourceRoot = await dependencies.selectSourceProjectDirectory(window);
        if (!sourceRoot) {
          return ProjectResourceImportChooseResponseSchema.parse({
            ok: true,
            status: 'cancelled',
          });
        }
        return await dependencies.projectResourceImportService.selectSourceProject(
          request,
          sourceRoot,
        );
      } catch (error) {
        return ProjectResourceImportChooseResponseSchema.parse({
          ok: false,
          error: toImportError(error, request.projectRoot),
        });
      }
    },
  );

  ipc.handle(
    IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_PREVIEW,
    (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_PREVIEW,
      );
      const request =
        ProjectResourceImportPreviewRequestSchema.parse(rawRequest);
      try {
        return dependencies.projectResourceImportService.previewImport(request);
      } catch (error) {
        return ProjectResourceImportPreviewResponseSchema.parse({
          ok: false,
          error: toImportError(error, request.projectRoot),
        });
      }
    },
  );

  ipc.handle(
    IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_APPLY,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        IPC_CHANNELS.PROJECT_RESOURCE_IMPORT_APPLY,
      );
      const request = ProjectResourceImportApplyRequestSchema.parse(rawRequest);
      try {
        const operation =
          await dependencies.projectResourceImportService.importResources(
            request,
          );
        return ProjectResourceImportApplyResponseSchema.parse({
          ok: true,
          status: 'completed',
          ...operation,
        });
      } catch (error) {
        return ProjectResourceImportApplyResponseSchema.parse({
          ok: false,
          error: toImportError(error, request.projectRoot),
        });
      }
    },
  );

  return () => {
    ipc.dispose();
  };
}
