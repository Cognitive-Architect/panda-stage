import { type BrowserWindow } from 'electron';
import {
  ProjectOperationResponseSchema,
  type ProjectDocument,
  type ProjectOperationResponse,
  type ProjectSwitchGuardRequest,
  type ProjectSwitchGuardOutcome,
} from '../../shared/project-api';
import { projectInvoke } from '../../shared/ipc/invoke/project';
import { ProjectService, ProjectServiceError } from '../services/ProjectService';
import { assertChannelTrustedSender } from './trusted-sender';
import { createIpcRegistrar } from './registration';

interface ProjectIpcHandlerDependencies {
  seriesContinuity?: ReturnType<typeof import('./desktop-automation-series').createDesktopAutomationSeries>;
  seriesProduction?: import('../services/SeriesProductionService').SeriesProductionService;
  getMainWindow: () => BrowserWindow | null;
  projectService: ProjectService;
  selectProjectDirectory?: (
    window: BrowserWindow,
  ) => Promise<string | null>;
  openProjectFolder?: (projectRoot: string) => Promise<string>;
  confirmProjectSwitch?: (
    request: ProjectSwitchGuardRequest,
  ) => Promise<ProjectSwitchGuardOutcome>;
  onProjectAccessed?: (document: ProjectDocument) => void | Promise<void>;
  onUpgradePublished?: (document: ProjectDocument, source: string, version: string) => Promise<void>;
  onProjectContextChanged?: () => void;
  onRecentProjectError?: (error: unknown) => void;
}

function failure(
  error: unknown,
  projectRoot: string,
  fallbackCode: 'CREATE_FAILED' | 'OPEN_FAILED' | 'SAVE_FAILED',
): ProjectOperationResponse {
  const normalized =
    error instanceof ProjectServiceError
      ? error
      : new ProjectServiceError(
          fallbackCode,
          projectRoot,
          `Project operation failed at ${projectRoot}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
  return ProjectOperationResponseSchema.parse({
    ok: false,
    error: {
      code: normalized.code,
      message: normalized.message,
      projectRoot: normalized.projectRoot,
      ...(normalized.currentProject
        ? { currentProject: normalized.currentProject }
        : {}),
      ...(normalized.currentRevision !== undefined
        ? { currentRevision: normalized.currentRevision }
        : {}),
    },
  });
}

async function recordProjectAccess(
  dependencies: ProjectIpcHandlerDependencies,
  document: ProjectDocument,
): Promise<void> {
  try {
    await dependencies.onProjectAccessed?.(document);
  } catch (error) {
    dependencies.onRecentProjectError?.(error);
  }
}

export function registerProjectIpcHandlers(
  dependencies: ProjectIpcHandlerDependencies,
): () => void {
  const ipc = createIpcRegistrar();
  // Only the trusted current editor may cancel its in-flight upgrade. A
  // cancellation after publication cannot roll back the newly owned document.
  const upgrades = new Map<string, AbortController>();
  ipc.handle(projectInvoke.cancelUpgrade, async (event, rawRequest: unknown) => {
    assertChannelTrustedSender(event, dependencies.getMainWindow(), projectInvoke.cancelUpgrade.channel);
    const { operationId } = projectInvoke.cancelUpgrade.request.parse(rawRequest);
    const active = upgrades.get(operationId);
    active?.abort();
    return { accepted: !!active };
  });

  ipc.handle(
    projectInvoke.chooseDirectory,
    async (event, rawRequest: unknown) => {
      const window = assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        projectInvoke.chooseDirectory.channel,
      );
      projectInvoke.chooseDirectory.request.parse(rawRequest);
      if (!dependencies.selectProjectDirectory) {
        throw new Error('Project directory selection is unavailable.');
      }
      const projectRoot =
        await dependencies.selectProjectDirectory(window);
      return projectInvoke.chooseDirectory.response.parse(
        projectRoot
          ? { ok: true, status: 'selected', projectRoot }
          : { ok: true, status: 'cancelled' },
      );
    },
  );

  ipc.handle(
    projectInvoke.openFolder,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        projectInvoke.openFolder.channel,
      );
      const request = projectInvoke.openFolder.request.parse(rawRequest);
      if (!dependencies.openProjectFolder) {
        return projectInvoke.openFolder.response.parse({
          ok: false,
          error: '打开项目文件夹功能不可用。',
        });
      }
      try {
        const error = await dependencies.openProjectFolder(
          request.projectRoot,
        );
        return projectInvoke.openFolder.response.parse(
          error ? { ok: false, error } : { ok: true },
        );
      } catch (error) {
        return projectInvoke.openFolder.response.parse({
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : '打开项目文件夹失败。',
        });
      }
    },
  );

  ipc.handle(
    projectInvoke.confirmSwitch,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        projectInvoke.confirmSwitch.channel,
      );
      const request = projectInvoke.confirmSwitch.request.parse(rawRequest);
      if (!dependencies.confirmProjectSwitch) {
        throw new Error('Project switch confirmation is unavailable.');
      }
      return projectInvoke.confirmSwitch.response.parse({
        outcome: await dependencies.confirmProjectSwitch(request),
      });
    },
  );

  ipc.handle(
    projectInvoke.create,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        projectInvoke.create.channel,
      );
      const request = projectInvoke.create.request.parse(rawRequest);
      try {
        const value = await dependencies.projectService.create(
          request.projectRoot,
          request.metadata,
        );
        dependencies.onProjectContextChanged?.();
        await recordProjectAccess(dependencies, value);
        return projectInvoke.create.response.parse({ ok: true, value });
      } catch (error) {
        return failure(error, request.projectRoot, 'CREATE_FAILED');
      }
    },
  );

  ipc.handle(
    projectInvoke.createAt,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        projectInvoke.createAt.channel,
      );
      const request = projectInvoke.createAt.request.parse(rawRequest);
      try {
        const value = await dependencies.projectService.createAt(
          request.parentDirectory,
          request.projectName,
          request.metadata,
          request.templateRoot, request.seriesEpisode,
        );
        dependencies.onProjectContextChanged?.();
        await recordProjectAccess(dependencies, value);
        return projectInvoke.createAt.response.parse({ ok: true, value });
      } catch (error) {
        return failure(error, request.parentDirectory, 'CREATE_FAILED');
      }
    },
  );

  ipc.handle(
    projectInvoke.saveTemplate,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(event, dependencies.getMainWindow(), projectInvoke.saveTemplate.channel);
      const request = projectInvoke.saveTemplate.request.parse(rawRequest);
      try {
        const value = await dependencies.projectService.saveAsTemplate(request);
        return projectInvoke.saveTemplate.response.parse({ ok: true, value });
      } catch (error) {
        return failure(error, request.parentDirectory, 'CREATE_FAILED');
      }
    },
  );

  ipc.handle(
    projectInvoke.saveCopy,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(event, dependencies.getMainWindow(), projectInvoke.saveCopy.channel);
      const request = projectInvoke.saveCopy.request.parse(rawRequest);
      try {
        if (request.upgradeSourceVersion) {
          const operationId = request.upgradeOperationId;
          if (operationId && upgrades.has(operationId)) throw Error('该升级已在进行。');
          const active = new AbortController();
          if (operationId) upgrades.set(operationId, active);
          let document: ProjectDocument;
          try {
            ({ document } = await dependencies.projectService.upgradeProject({
              ...request, upgradeSourceVersion: request.upgradeSourceVersion,
              editor: { openInstanceId: request.openInstanceId, revision: request.revision },
            }, () => { if (active.signal.aborted) throw Error('已取消保存新版。'); }));
          } finally {
            if (operationId) upgrades.delete(operationId);
          }
          try {
            await dependencies.onUpgradePublished?.(document, request.projectRoot, request.upgradeSourceVersion);
          } catch (error) {
            // The native commit is final even if the launcher cannot be updated.
            document = { ...document, upgradeRecentFailed: true };
            dependencies.onRecentProjectError?.(error);
          }
          return projectInvoke.saveCopy.response.parse({ ok: true, value: document });
        }
        const value = await dependencies.projectService.saveAsCopy(request, () => {
          dependencies.projectService.assertOpenInstance(request.projectRoot, {
            projectId: request.project.id,
            project: request.project,
            openInstanceId: request.openInstanceId,
            revision: request.revision,
          });
        });
        return projectInvoke.saveCopy.response.parse({ ok: true, value });
      } catch (error) {
        return failure(error, request.parentDirectory, 'CREATE_FAILED');
      }
    },
  );

  ipc.handle(projectInvoke.seriesPerformance, async (event, rawRequest: unknown) => {
    const contract = projectInvoke.seriesPerformance;
    assertChannelTrustedSender(event, dependencies.getMainWindow(), contract.channel);
    const { command, editor } = contract.request.parse(rawRequest);
    const response = dependencies.seriesContinuity ? await dependencies.seriesContinuity(command, editor) :
      { ok: false, code: 'UNAVAILABLE', message: '当前设备没有场记服务。' };
    return contract.response.parse(response);
  });

  ipc.handle(
    projectInvoke.seriesProduction,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(event, dependencies.getMainWindow(), projectInvoke.seriesProduction.channel);
      const action = projectInvoke.seriesProduction.request.parse(rawRequest);
      try {
        if (!dependencies.seriesProduction) throw new Error('当前设备没有系列批量生产服务。');
        return projectInvoke.seriesProduction.response.parse({ ok: true, value: await dependencies.seriesProduction.command(action) });
      } catch (error) {
        return projectInvoke.seriesProduction.response.parse({ ok: false,
          message: (error instanceof Error ? error.message : String(error)).slice(0, 1200) });
      }
    },
  );

  ipc.handle(
    projectInvoke.inspectTemplate,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(event, dependencies.getMainWindow(), projectInvoke.inspectTemplate.channel);
      const request = projectInvoke.inspectTemplate.request.parse(rawRequest);
      try {
        const value = await dependencies.projectService.inspectTemplate(request.templateRoot);
        return projectInvoke.inspectTemplate.response.parse({ ok: true, value });
      } catch (error) {
        const failed = failure(error, request.templateRoot, 'OPEN_FAILED');
        if (failed.ok) throw new Error('Unexpected template inspection result.', { cause: error });
        return projectInvoke.inspectTemplate.response.parse({ ok: false, error: failed.error });
      }
    },
  );

  ipc.handle(
    projectInvoke.open,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        projectInvoke.open.channel,
      );
      const request = projectInvoke.open.request.parse(rawRequest);
      try {
        const value = await dependencies.projectService.open(
          request.projectRoot,
        );
        dependencies.onProjectContextChanged?.();
        await recordProjectAccess(dependencies, value);
        const offered = dependencies.projectService.offerOpened?.(value);
        if (offered && offered !== value && offered.openToken) return { ok: true, value: offered } satisfies ProjectOperationResponse;
        return projectInvoke.open.response.parse({ ok: true, value });
      } catch (error) {
        return failure(error, request.projectRoot, 'OPEN_FAILED');
      }
    },
  );

  ipc.handle(
    projectInvoke.save,
    async (event, rawRequest: unknown) => {
      assertChannelTrustedSender(
        event,
        dependencies.getMainWindow(),
        projectInvoke.save.channel,
      );
      const request = projectInvoke.save.request.parse(rawRequest);
      try {
        const value = 'updateToken' in request
          ? await dependencies.projectService.saveTracked(request)
          : await dependencies.projectService.save(request.projectRoot, request.project, request.revision);
        await recordProjectAccess(dependencies, value);
        if ('updateToken' in request && request.receiptOnly) {
          const { project, nextUpdateToken, ...receipt } = value as Awaited<
            ReturnType<ProjectService['saveTracked']>
          >;
          return projectInvoke.save.response.parse({
            ok: true,
            receipt,
            proof: {
              ...request,
              projectId: project.id,
              ...(nextUpdateToken ? { nextUpdateToken } : {}),
            },
          });
        }
        return projectInvoke.save.response.parse({ ok: true, value });
      } catch (error) {
        return failure(error, request.projectRoot, 'SAVE_FAILED');
      }
    },
  );

  return () => {
    for (const active of upgrades.values()) active.abort();
    upgrades.clear();
    ipc.dispose();
  };
}
