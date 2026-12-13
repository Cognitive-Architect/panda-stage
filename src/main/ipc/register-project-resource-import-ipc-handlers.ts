import {
  type BrowserWindow,
} from 'electron';
import {
  type ProjectResourceImportError,
} from '../../shared/project-resource-import-api';
import { projectResourceImportInvoke } from '../../shared/ipc/invoke/project-resource-import';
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
    projectResourceImportInvoke.chooseSource,
    async (event, rawRequest: unknown) => {
      const window = assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        projectResourceImportInvoke.chooseSource.channel,
      );
      const request = projectResourceImportInvoke.chooseSource.request.parse(rawRequest);
      try {
        const sourceRoot = await dependencies.selectSourceProjectDirectory(window);
        if (!sourceRoot) {
          return projectResourceImportInvoke.chooseSource.response.parse({
            ok: true,
            status: 'cancelled',
          });
        }
        return await dependencies.projectResourceImportService.selectSourceProject(
          request,
          sourceRoot,
        );
      } catch (error) {
        return projectResourceImportInvoke.chooseSource.response.parse({
          ok: false,
          error: toImportError(error, request.projectRoot),
        });
      }
    },
  );

  ipc.handle(
    projectResourceImportInvoke.preview,
    (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        projectResourceImportInvoke.preview.channel,
      );
      const request =
        projectResourceImportInvoke.preview.request.parse(rawRequest);
      try {
        return dependencies.projectResourceImportService.previewImport(request);
      } catch (error) {
        return projectResourceImportInvoke.preview.response.parse({
          ok: false,
          error: toImportError(error, request.projectRoot),
        });
      }
    },
  );

  ipc.handle(
    projectResourceImportInvoke.apply,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        projectResourceImportInvoke.apply.channel,
      );
      const request = projectResourceImportInvoke.apply.request.parse(rawRequest);
      try {
        const operation =
          await dependencies.projectResourceImportService.importResources(
            request,
          );
        return projectResourceImportInvoke.apply.response.parse({
          ok: true,
          status: 'completed',
          ...operation,
        });
      } catch (error) {
        return projectResourceImportInvoke.apply.response.parse({
          ok: false,
          error: toImportError(error, request.projectRoot),
        });
      }
    },
  );

  const visual = projectResourceImportInvoke.readVisual;
  ipc.handle(visual, async (event, rawRequest: unknown) => {
    assertChannelTrustedSender(event, dependencies.getMainWindow(), visual.channel);
    const request = visual.request.parse(rawRequest);
    try {
      return visual.response.parse(await dependencies.projectResourceImportService.readResourceVisual(request));
    } catch {
      return visual.response.parse({ ok: false, message: '来源预览已失效，请重新选择来源。' });
    }
  });

  const read = projectResourceImportInvoke.readAppearance;
  ipc.handle(read, async (event, raw: unknown) => {
    assertChannelTrustedSender(event, dependencies.getMainWindow(), read.channel);
    const request = read.request.parse(raw);
    try {
      return read.response.parse(await dependencies.projectResourceImportService.readAppearanceImage(request));
    } catch (error) {
      return read.response.parse({ ok: false, error: { code: 'ASSET_CANVAS_IMAGE_READ_FAILED',
        message: error instanceof Error ? error.message : '无法读取换源预览。', assetId: request.assetId } });
    }
  });
  const plan = projectResourceImportInvoke.planAppearance;
  ipc.handle(plan, (event, raw: unknown) => {
    assertChannelTrustedSender(event, dependencies.getMainWindow(), plan.channel);
    return plan.response.parse(dependencies.projectResourceImportService.planExternalAppearance(plan.request.parse(raw)));
  });
  const apply = projectResourceImportInvoke.applyAppearance;
  ipc.handle(apply, async (event, raw: unknown) => {
    assertChannelTrustedSender(event, dependencies.getMainWindow(), apply.channel);
    return apply.response.parse(await dependencies.projectResourceImportService.applyExternalAppearance(apply.request.parse(raw)));
  });

  return () => {
    ipc.dispose();
  };
}
